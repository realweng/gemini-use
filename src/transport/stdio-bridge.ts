import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const STALE_LOCK_MS = 15_000;
const POLL_INTERVAL_MS = 150;
const EXPECTED_SERVICE_NAME = "gemini-use";

export interface StdioBridgeOptions {
  daemonUrl: string;
  authToken?: string;
  autoStartDaemon?: boolean;
  stateDir?: string;
  entryScriptPath?: string;
  startupTimeoutMs?: number;
  probeTimeoutMs?: number;
}

export interface SpawnedDaemonHandle {
  pid?: number;
  earlyFailure?: Promise<string>;
}

export interface EnsureDaemonDeps {
  probe?: (healthUrl: string, timeoutMs: number) => Promise<boolean>;
  spawnDaemon?: (opts: {
    entryScriptPath: string;
    daemonUrl: string;
    host: string;
    port: string;
    authToken?: string;
    logPath: string;
  }) => SpawnedDaemonHandle;
  isPidAlive?: (pid: number) => boolean;
  pollIntervalMs?: number;
  staleLockMs?: number;
}

export interface EnsureDaemonResult {
  started: boolean;
  reused: boolean;
  pid?: number;
}

interface LockPayload {
  pid: number;
  token: string;
  startedAt: number;
}

export function isAutoStartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.GEMINI_USE_AUTO_START_DAEMON;
  if (raw === undefined || raw.trim() === "") return true;
  const norm = raw.trim().toLowerCase();
  return norm !== "false" && norm !== "0" && norm !== "no" && norm !== "off";
}

export function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = normalizeHostname(hostname);
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

export function resolveHealthUrl(daemonUrl: string): string {
  const u = new URL(daemonUrl);
  u.pathname = "/health";
  u.search = "";
  u.hash = "";
  return u.toString();
}

export function computeEndpointHash(daemonUrl: string): string {
  const u = new URL(daemonUrl);
  const host = normalizeHostname(u.hostname);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return crypto.createHash("sha256").update(`${host}:${port}`).digest("hex").slice(0, 10);
}

export class OAuthDaemonMismatchError extends Error {
  constructor(healthUrl: string) {
    super(
      `An OAuth-protected gemini-use daemon is already running at ${healthUrl}. ` +
        `Local --bridge mode cannot connect to an OAuth daemon. ` +
        `Use the dedicated local port (default 3848, e.g. GEMINI_USE_DAEMON_URL=http://127.0.0.1:3848/mcp) or connect Gemini Desktop directly to the Remote HTTPS MCP URL.`
    );
    this.name = "OAuthDaemonMismatchError";
  }
}

export async function probeDaemonHealth(healthUrl: string, timeoutMs = 800): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  try {
    const res = await fetch(healthUrl, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    const body = (await res.json()) as { ok?: unknown; name?: unknown; authMode?: unknown };
    if (body?.ok === true && body?.name === EXPECTED_SERVICE_NAME) {
      if (body.authMode === "oauth") {
        throw new OAuthDaemonMismatchError(healthUrl);
      }
      return true;
    }
    return false;
  } catch (err) {
    if (err instanceof OAuthDaemonMismatchError) {
      throw err;
    }
    return false;
  }
}

function defaultEntryScriptPath(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), "..", "index.js");
}

function defaultStateDir(): string {
  const trimmed = process.env.GEMINI_USE_STATE_DIR?.trim();
  if (trimmed) {
    return trimmed.startsWith("~/")
      ? path.join(os.homedir(), trimmed.slice(2))
      : path.resolve(trimmed);
  }
  return path.join(os.homedir(), ".gemini-use", "state");
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but owned by another user; ESRCH means dead
    return code === "EPERM";
  }
}

function spawnDetachedDaemon(opts: {
  entryScriptPath: string;
  daemonUrl: string;
  host: string;
  port: string;
  authToken?: string;
  logPath: string;
}): SpawnedDaemonHandle {
  if (!fs.existsSync(opts.entryScriptPath)) {
    throw new Error(`Daemon entry script not found: ${opts.entryScriptPath}`);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GEMINI_USE_MODE: "daemon",
    GEMINI_USE_HOST: opts.host,
    GEMINI_USE_PORT: opts.port,
  };
  if (opts.authToken) {
    env.GEMINI_USE_AUTH_TOKEN = opts.authToken;
  } else {
    // Prevent silently inheriting a stale auth token from parent process env
    delete env.GEMINI_USE_AUTH_TOKEN;
  }
  delete env.GEMINI_USE_DAEMON_URL;

  fs.mkdirSync(path.dirname(opts.logPath), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(opts.logPath, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [opts.entryScriptPath, "--daemon", "--local"], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env,
    });
  } finally {
    fs.closeSync(logFd);
  }

  const earlyFailure = new Promise<string>((resolve) => {
    child.once("error", (err) => {
      resolve(`Failed to spawn daemon process: ${err.message}`);
    });
    child.once("exit", (code, signal) => {
      resolve(
        `Auto-started daemon exited prematurely (code=${code ?? "null"}, signal=${signal ?? "null"}).`
      );
    });
  });

  child.unref();
  return { pid: child.pid, earlyFailure };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function readLockPayload(lockPath: string): Promise<LockPayload | null> {
  try {
    const raw = await fsp.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.token === "string" &&
      typeof parsed.startedAt === "number"
    ) {
      return parsed as LockPayload;
    }
    return null;
  } catch {
    return null;
  }
}

async function isLockStaleOrDead(
  lockPath: string,
  staleLockMs: number,
  isPidAlive: (pid: number) => boolean
): Promise<boolean> {
  const stat = await fsp.stat(lockPath);
  if (Date.now() - stat.mtimeMs > staleLockMs) {
    return true;
  }
  const payload = await readLockPayload(lockPath);
  return Boolean(payload && !isPidAlive(payload.pid));
}

async function tryReclaimStaleLock(
  lockPath: string,
  staleLockMs: number,
  isPidAlive: (pid: number) => boolean
): Promise<boolean> {
  const reclaimMutexPath = `${lockPath}.reclaiming`;
  let mutexFh: fsp.FileHandle;
  try {
    mutexFh = await fsp.open(reclaimMutexPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Clean up abandoned reclaim mutex if it is older than 5s
      try {
        const stat = await fsp.stat(reclaimMutexPath);
        if (Date.now() - stat.mtimeMs > 5_000) {
          await fsp.rm(reclaimMutexPath, { force: true }).catch(() => {});
        }
      } catch {
        // Ignore if already removed
      }
      return false;
    }
    throw err;
  }

  try {
    await mutexFh.close();
    // Re-verify staleness inside the exclusive reclaim critical section
    let stale = false;
    try {
      stale = await isLockStaleOrDead(lockPath, staleLockMs, isPidAlive);
    } catch {
      // Lock already disappeared
      return true;
    }
    if (!stale) {
      return false;
    }
    await fsp.rm(lockPath, { force: true });
    return true;
  } finally {
    await fsp.rm(reclaimMutexPath, { force: true }).catch(() => {});
  }
}

async function tryAcquireLock(
  lockPath: string,
  staleLockMs: number,
  isPidAlive: (pid: number) => boolean
): Promise<string | null> {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = crypto.randomUUID();
    try {
      const fh = await fsp.open(lockPath, "wx", 0o600);
      try {
        const payload: LockPayload = { pid: process.pid, token, startedAt: Date.now() };
        await fh.writeFile(JSON.stringify(payload), "utf8");
      } catch (writeErr) {
        await fsp.rm(lockPath, { force: true }).catch(() => {});
        throw writeErr;
      } finally {
        await fh.close();
      }
      return token;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;

      // Fast pre-check before touching the reclaim mutex
      let maybeStale = false;
      try {
        maybeStale = await isLockStaleOrDead(lockPath, staleLockMs, isPidAlive);
      } catch {
        // Lock disappeared between EEXIST and stat; retry immediately
        continue;
      }

      if (!maybeStale) {
        return null;
      }

      const reclaimed = await tryReclaimStaleLock(lockPath, staleLockMs, isPidAlive);
      if (reclaimed) {
        continue;
      }
      return null;
    }
  }
  return null;
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  const payload = await readLockPayload(lockPath);
  if (payload && payload.token !== token) {
    // Ownership changed; do NOT delete another process's lock
    return;
  }
  await fsp.rm(lockPath, { force: true }).catch(() => {});
}

async function waitForHealth(
  probe: (url: string, timeoutMs: number) => Promise<boolean>,
  healthUrl: string,
  probeTimeoutMs: number,
  deadlinePerfMs: number,
  pollIntervalMs: number,
  earlyFailure?: Promise<string>
): Promise<{ ready: boolean; earlyError?: string }> {
  let earlyError: string | undefined;
  let exitedEarly = false;
  if (earlyFailure) {
    void earlyFailure.then((msg) => {
      earlyError = msg;
      exitedEarly = true;
    });
  }

  while (true) {
    if (exitedEarly) return { ready: false, earlyError };
    const remaining = deadlinePerfMs - performance.now();
    if (remaining <= 0) return { ready: false };

    const budget = Math.min(probeTimeoutMs, Math.max(1, Math.floor(remaining)));
    if (await probe(healthUrl, budget)) {
      return { ready: true };
    }
    if (exitedEarly) return { ready: false, earlyError };

    const afterProbe = deadlinePerfMs - performance.now();
    if (afterProbe <= 0) return { ready: false };

    const waitMs = Math.min(pollIntervalMs, afterProbe);
    if (earlyFailure) {
      const race = await Promise.race([
        sleep(waitMs).then(() => null),
        earlyFailure.then((msg) => msg),
      ]);
      if (race !== null) return { ready: false, earlyError: race };
    } else {
      await sleep(waitMs);
    }
  }
}

export async function ensureDaemonRunning(
  options: StdioBridgeOptions,
  deps: EnsureDaemonDeps = {}
): Promise<EnsureDaemonResult> {
  const probe = deps.probe ?? probeDaemonHealth;
  const spawnDaemon = deps.spawnDaemon ?? spawnDetachedDaemon;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const probeTimeoutMs = options.probeTimeoutMs ?? 800;
  const startupTimeoutMs = options.startupTimeoutMs ?? 8_000;
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const staleLockMs = Math.max(deps.staleLockMs ?? STALE_LOCK_MS, startupTimeoutMs + 2_000);

  const parsedUrl = new URL(options.daemonUrl);
  const host = normalizeHostname(parsedUrl.hostname);
  const port = parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80");
  const healthUrl = resolveHealthUrl(options.daemonUrl);

  // 1. Fast path: daemon already running and verified as gemini-use
  if (await probe(healthUrl, probeTimeoutMs)) {
    return { started: false, reused: true };
  }

  const autoStart = options.autoStartDaemon ?? isAutoStartEnabled();
  if (!autoStart) {
    const reason =
      options.autoStartDaemon === false
        ? "autoStartDaemon option is false"
        : "GEMINI_USE_AUTO_START_DAEMON is disabled";
    throw new Error(`gemini-use daemon is not reachable at ${healthUrl} and ${reason}.`);
  }

  if (!isLoopbackHostname(parsedUrl.hostname)) {
    throw new Error(
      `Refusing to auto-start local daemon for non-loopback host "${parsedUrl.hostname}". Auto-start is only allowed for localhost / 127.0.0.1 / ::1.`
    );
  }

  const stateDir = options.stateDir ?? defaultStateDir();
  const key = computeEndpointHash(options.daemonUrl);
  const lockPath = path.join(stateDir, `daemon-${key}.lock`);
  const logPath = path.join(stateDir, `daemon-${key}.log`);
  const entryScriptPath = options.entryScriptPath ?? defaultEntryScriptPath();
  const deadlinePerfMs = performance.now() + startupTimeoutMs;

  while (performance.now() < deadlinePerfMs) {
    const token = await tryAcquireLock(lockPath, staleLockMs, isPidAlive);

    if (!token) {
      // Follower path: wait briefly, checking health and re-competing if lock disappears
      const remaining = deadlinePerfMs - performance.now();
      if (remaining <= 0) break;
      const budget = Math.min(probeTimeoutMs, Math.max(1, Math.floor(remaining)));
      if (await probe(healthUrl, budget)) {
        return { started: false, reused: true };
      }
      const afterProbe = deadlinePerfMs - performance.now();
      if (afterProbe <= 0) break;
      await sleep(Math.min(pollIntervalMs, afterProbe));
      continue;
    }

    // Leader path
    try {
      if (await probe(healthUrl, probeTimeoutMs)) {
        return { started: false, reused: true };
      }

      const handle = spawnDaemon({
        entryScriptPath,
        daemonUrl: options.daemonUrl,
        host,
        port,
        authToken: options.authToken,
        logPath,
      });

      const waitRes = await waitForHealth(
        probe,
        healthUrl,
        probeTimeoutMs,
        deadlinePerfMs,
        pollIntervalMs,
        handle.earlyFailure
      );

      if (!waitRes.ready) {
        const detail = waitRes.earlyError
          ? waitRes.earlyError
          : `Auto-started gemini-use daemon did not become healthy at ${healthUrl} within ${startupTimeoutMs}ms.`;
        throw new Error(`${detail} Check ${logPath}.`);
      }

      return { started: true, reused: false, pid: handle.pid };
    } finally {
      await releaseLock(lockPath, token);
    }
  }

  throw new Error(
    `Timed out waiting for gemini-use daemon at ${healthUrl} within ${startupTimeoutMs}ms. Check ${logPath}.`
  );
}

export const BRIDGE_CALL_TOOL_TIMEOUT_MS = 360_000;
export const BRIDGE_CALL_TOOL_MAX_TOTAL_TIMEOUT_MS = 660_000;

export interface BridgeCallToolExtra {
  _meta?: { progressToken?: string | number };
  signal?: AbortSignal;
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

export function buildBridgeCallToolOptions(extra?: BridgeCallToolExtra) {
  const progressToken = extra?._meta?.progressToken;
  const hasProgress =
    progressToken !== undefined && typeof extra?.sendNotification === "function";

  return {
    timeout: BRIDGE_CALL_TOOL_TIMEOUT_MS,
    resetTimeoutOnProgress: true,
    maxTotalTimeout: BRIDGE_CALL_TOOL_MAX_TOTAL_TIMEOUT_MS,
    ...(extra?.signal ? { signal: extra.signal } : {}),
    ...(hasProgress
      ? {
          onprogress: (progress: { progress: number; total?: number; message?: string }) => {
            void extra!
              .sendNotification!({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: progress.progress,
                  ...(progress.total !== undefined ? { total: progress.total } : {}),
                  ...(progress.message !== undefined ? { message: progress.message } : {}),
                },
              })
              .catch(() => {});
          },
        }
      : {}),
  };
}

export async function startStdioBridge(options: StdioBridgeOptions): Promise<void> {
  const daemonState = await ensureDaemonRunning(options);
  console.error(
    `[gemini-use-bridge] daemon ${daemonState.started ? `auto-started (pid=${daemonState.pid ?? "unknown"})` : "reused"} at ${options.daemonUrl}`
  );

  const headers: Record<string, string> = {};
  if (options.authToken) {
    headers.Authorization = `Bearer ${options.authToken}`;
  }

  const upstreamTransport = new StreamableHTTPClientTransport(new URL(options.daemonUrl), {
    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
  });

  const upstreamClient = new Client(
    { name: "gemini-use-bridge", version: "0.10.1" },
    { capabilities: {} }
  );
  await upstreamClient.connect(upstreamTransport);

  const localServer = new Server(
    { name: "gemini-use-bridge", version: "0.10.1" },
    { capabilities: { tools: {} } }
  );

  localServer.setRequestHandler(ListToolsRequestSchema, async () => {
    return upstreamClient.listTools();
  });

  localServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await upstreamClient.callTool(
      {
        name: request.params.name,
        arguments: request.params.arguments,
      },
      undefined,
      buildBridgeCallToolOptions(extra as BridgeCallToolExtra)
    );
    return result;
  });

  const stdioTransport = new StdioServerTransport();
  await localServer.connect(stdioTransport);

  process.stdin.once("end", () => {
    void upstreamClient
      .close()
      .catch(() => {})
      .finally(() => process.exit(0));
  });

  console.error(`[gemini-use-bridge] connected to daemon at ${options.daemonUrl}`);
}
