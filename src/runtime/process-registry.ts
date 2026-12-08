import { execFile, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { AppError } from "../errors.js";
import { checkCommandSafety } from "../security/command-guard.js";
import type { PathGuard } from "../security/path-guard.js";
import { killProcessGroup, spawnInProcessGroup } from "./process-group.js";
import type { ProcessRecord, TaskStore } from "./task-store.js";

const execFileAsync = promisify(execFile);

const PROCESS_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const KEYCHAIN_DENIAL_RE = /-25308|errSecInteractionNotAllowed|SecurityServer|Keychain.*(denied|locked|not allowed)/i;
const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_IDLE_TTL_MIN = 60;
const DEFAULT_MAX_CONCURRENT = 4;
const HARD_MAX_CONCURRENT = 8;
const SWEEP_INTERVAL_MS = 60_000;
const WAKE_JUMP_THRESHOLD_MS = 90_000;
const POST_WAKE_GRACE_MS = 60_000;

export type DaemonMode = "launchagent" | "terminal" | "sandbox_bridge" | "non_macos";

export interface RuntimeProvenance {
  daemon_mode: DaemonMode;
  keychain_access: boolean;
}

export interface HealthProbeResult {
  healthy: boolean;
  target: string;
  reason?: "ok" | "early_exit" | "port_collision" | "http_status" | "connect_error" | "timeout";
  http_status?: number;
  detail?: string;
  port_owner?: string;
}

export interface StartProcessInput {
  id: string;
  command: string;
  args?: string[];
  cwd?: string;
  health_check?: string;
  ready_timeout_ms?: number;
  idle_ttl_minutes?: number;
  force_rotate_log?: boolean;
}

export interface ProcessLogsInput {
  id: string;
  cursor?: string;
  tail_lines?: number;
  max_chars?: number;
  raw?: boolean;
}

export interface ProcessLogsResult {
  id: string;
  status: ProcessRecord["status"];
  stop_reason: ProcessRecord["stop_reason"];
  generation: number;
  next_cursor: string;
  truncated: boolean;
  dropped_bytes: number;
  output: string;
  keychain_hint?: string;
}

export interface ProcessRegistryOptions {
  store: TaskStore;
  pathGuard: PathGuard;
  stateDir: string;
  isDaemonMode?: boolean;
  defaultIdleTtlMinutes?: number;
  maxConcurrent?: number;
  logMaxBytes?: number;
}

export function validateProcessId(id: string): string {
  const trimmed = id.trim();
  if (!PROCESS_ID_RE.test(trimmed)) {
    throw new AppError(
      "INVALID_INPUT",
      `Invalid process id "${id}". Must match ${PROCESS_ID_RE.source}.`
    );
  }
  return trimmed;
}

export function stripAnsiAndCarriageReturns(raw: string): string {
  const noAnsi = raw.replace(ANSI_ESCAPE_RE, "");
  return noAnsi
    .split("\n")
    .map((line) => {
      const idx = line.lastIndexOf("\r");
      return idx >= 0 ? line.slice(idx + 1) : line;
    })
    .join("\n");
}

export interface ParsedHealthCheck {
  kind: "tcp" | "http";
  raw: string;
  host: string;
  port: number;
  path?: string;
}

export function parseLoopbackHealthCheck(raw: string): ParsedHealthCheck {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("tcp:")) {
    const portStr = trimmed.slice(4).trim();
    if (!/^\d+$/.test(portStr)) {
      throw new AppError("HEALTH_CHECK_BLOCKED", `Invalid tcp health_check "${raw}". Use tcp:<port>.`);
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new AppError("HEALTH_CHECK_BLOCKED", `TCP health_check port out of range: ${port}.`);
    }
    return { kind: "tcp", raw: trimmed, host: "localhost", port };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(
      "HEALTH_CHECK_BLOCKED",
      `Invalid health_check "${raw}". Expected tcp:<port> or http://localhost:<port>/path.`
    );
  }

  if (parsed.protocol !== "http:") {
    throw new AppError(
      "HEALTH_CHECK_BLOCKED",
      `Only http:// loopback health_check URLs are permitted (got "${parsed.protocol}").`
    );
  }

  if (parsed.username || parsed.password) {
    throw new AppError(
      "HEALTH_CHECK_BLOCKED",
      `URL credentials (userinfo) are not allowed in health_check.`
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
    throw new AppError(
      "HEALTH_CHECK_BLOCKED",
      `Non-loopback health_check host "${parsed.hostname}" is blocked (SSRF protection).`
    );
  }

  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError("HEALTH_CHECK_BLOCKED", `Invalid health_check port: ${port}.`);
  }

  return {
    kind: "http",
    raw: trimmed,
    host,
    port,
    path: `${parsed.pathname || "/"}${parsed.search || ""}`,
  };
}

async function probeTcpHost(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function probeHttpHost(
  host: string,
  port: number,
  urlPath: string,
  timeoutMs: number
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const hostLiteral = host.includes(":") ? `[${host}]` : host;
  const target = `http://${hostLiteral}:${port}${urlPath}`;
  try {
    const res = await fetch(target, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    // Accept 2xx and 3xx redirects (e.g. Next.js / -> /login) without following them
    const ok = res.status >= 200 && res.status < 400;
    return { ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function inspectPortOwnerBestEffort(port: number): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "lsof",
      ["-n", "-P", `-iTCP:${port}`, "-sTCP:LISTEN"],
      { timeout: 2_000 }
    );
    const lines = stdout.trim().split(/\r?\n/);
    return lines.length > 1 ? lines.slice(0, 4).join("\n") : undefined;
  } catch {
    return undefined;
  }
}

async function queryOsProcessIdentity(
  pid: number
): Promise<{ alive: boolean; startTime: string | null; pgid: number | null }> {
  try {
    process.kill(pid, 0);
  } catch {
    return { alive: false, startTime: null, pgid: null };
  }

  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { timeout: 3_000, windowsHide: true }
      );
      const alive = Boolean(stdout.trim()) && !stdout.toLowerCase().includes("no tasks are running");
      return { alive, startTime: null, pgid: pid };
    } catch {
      return { alive: false, startTime: null, pgid: null };
    }
  }

  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-p", String(pid), "-o", "pgid=,lstart="],
      {
        timeout: 3_000,
        env: { ...process.env, LC_ALL: "C" },
      }
    );
    const line = stdout.trim();
    if (!line) return { alive: false, startTime: null, pgid: null };
    const m = line.match(/^(\d+)\s+(.+)$/);
    if (!m) return { alive: true, startTime: line, pgid: pid };
    return { alive: true, pgid: Number(m[1]), startTime: m[2]!.trim() };
  } catch {
    return { alive: false, startTime: null, pgid: null };
  }
}

async function detectMacOsProvenance(): Promise<RuntimeProvenance> {
  if (process.platform !== "darwin") {
    return { daemon_mode: "non_macos", keychain_access: true };
  }

  if (process.env.APP_SANDBOX_CONTAINER_ID) {
    return { daemon_mode: "sandbox_bridge", keychain_access: false };
  }

  let managerName = "";
  try {
    const { stdout } = await execFileAsync("launchctl", ["managername"], { timeout: 1_500 });
    managerName = stdout.trim();
  } catch {
    managerName = "";
  }

  const isTerminal = Boolean(
    process.stdout.isTTY ||
      process.env.TERM_PROGRAM ||
      process.env.ITERM_SESSION_ID ||
      process.env.TMUX
  );
  const xpc = process.env.XPC_SERVICE_NAME ?? "";
  const isLaunchAgent =
    !isTerminal &&
    (xpc.includes("gemini-use") || (managerName === "Aqua" && xpc !== "" && xpc !== "0"));

  if (isTerminal) {
    return { daemon_mode: "terminal", keychain_access: managerName === "Aqua" || managerName === "" };
  }
  if (isLaunchAgent) {
    return { daemon_mode: "launchagent", keychain_access: managerName === "Aqua" };
  }
  // Spawned non-interactively without LaunchAgent identity (e.g. from Gemini App bridge)
  return { daemon_mode: "sandbox_bridge", keychain_access: false };
}

function buildShellSpawnSpec(command: string): { bin: string; args: string[] } {
  if (process.platform === "win32") {
    return {
      bin: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
    };
  }
  const shell = fs.existsSync("/bin/zsh")
    ? "/bin/zsh"
    : fs.existsSync("/bin/bash")
      ? "/bin/bash"
      : "/bin/sh";
  return { bin: shell, args: ["-lc", command] };
}

function fingerprintCommand(command: string, args?: string[]): string {
  const payload = args && args.length > 0 ? JSON.stringify([command, ...args]) : command;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export class ProcessRegistry {
  private readonly store: TaskStore;
  private readonly pathGuard: PathGuard;
  private readonly logsDir: string;
  private readonly isDaemonMode: boolean;
  private readonly defaultIdleTtlMs: number;
  private readonly maxConcurrent: number;
  private readonly logMaxBytes: number;
  private readonly activeChildren = new Map<string, ChildProcess>();
  private provenance: RuntimeProvenance = { daemon_mode: "non_macos", keychain_access: true };
  private sweeperTimer: NodeJS.Timeout | null = null;
  private lastSweepWallMs = Date.now();
  private postWakeGraceUntil = 0;

  constructor(options: ProcessRegistryOptions) {
    this.store = options.store;
    this.pathGuard = options.pathGuard;
    this.logsDir = path.join(options.stateDir, "proc-logs");
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.isDaemonMode = options.isDaemonMode ?? false;
    const ttlMin = Math.max(1, Math.min(options.defaultIdleTtlMinutes ?? DEFAULT_IDLE_TTL_MIN, 60));
    this.defaultIdleTtlMs = ttlMin * 60 * 1000;
    this.maxConcurrent = Math.max(
      1,
      Math.min(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT, HARD_MAX_CONCURRENT)
    );
    this.logMaxBytes = options.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES;
  }

  async init(): Promise<{ reattached: number; crashedReconciled: number; purged: number }> {
    this.provenance = await detectMacOsProvenance();
    const rows = this.store.listProcesses(200);
    let reattached = 0;
    let crashedReconciled = 0;

    for (const row of rows) {
      if (row.status !== "running" && row.status !== "orphaned_reattached") continue;
      if (row.pid === null) {
        this.store.updateProcess(row.id, {
          status: "stopped",
          stop_reason: "crashed",
          stopped_at: Date.now(),
        });
        crashedReconciled++;
        continue;
      }

      const live = await queryOsProcessIdentity(row.pid);
      const startMatches =
        !row.start_time || !live.startTime || row.start_time === live.startTime;
      if (live.alive && startMatches) {
        if (row.status !== "orphaned_reattached") {
          this.store.updateProcess(row.id, { status: "orphaned_reattached" });
        }
        reattached++;
      } else {
        this.store.updateProcess(row.id, {
          status: "stopped",
          stop_reason: "crashed",
          stopped_at: Date.now(),
        });
        crashedReconciled++;
      }
    }

    const purged = await this.store.purgeExpiredProcesses(24);
    this.startIdleSweeper();
    return { reattached, crashedReconciled, purged };
  }

  getProvenance(): RuntimeProvenance {
    return { ...this.provenance };
  }

  getActiveCount(): number {
    return this.store.countActiveProcesses();
  }

  private resolveSafeLogPath(id: string): string {
    const safeId = validateProcessId(id);
    const realLogsDir = fs.realpathSync(this.logsDir);
    const candidate = path.resolve(realLogsDir, `${safeId}.log`);
    if (!candidate.startsWith(`${realLogsDir}${path.sep}`)) {
      throw new AppError("PATH_OUTSIDE_ROOT", `Log path escaped proc-logs directory for id "${safeId}".`);
    }
    return candidate;
  }

  private startIdleSweeper(): void {
    if (this.sweeperTimer) return;
    this.lastSweepWallMs = Date.now();
    this.sweeperTimer = setInterval(() => {
      void this.sweepIdleProcesses();
    }, SWEEP_INTERVAL_MS);
    if (!this.isDaemonMode) {
      this.sweeperTimer.unref();
    }
  }

  async sweepIdleProcesses(nowMs = Date.now()): Promise<string[]> {
    const elapsedWall = nowMs - this.lastSweepWallMs;
    this.lastSweepWallMs = nowMs;
    if (elapsedWall > WAKE_JUMP_THRESHOLD_MS) {
      this.postWakeGraceUntil = Math.max(this.postWakeGraceUntil, nowMs + POST_WAKE_GRACE_MS);
    }
    if (nowMs < this.postWakeGraceUntil) {
      return [];
    }

    const reaped: string[] = [];
    const rows = this.store.listProcesses(200);
    for (const row of rows) {
      if (row.status !== "running" && row.status !== "orphaned_reattached") continue;

      // Reconcile dead reattached processes lazily
      if (!this.activeChildren.has(row.id) && row.pid !== null) {
        const live = await queryOsProcessIdentity(row.pid);
        if (!live.alive) {
          this.store.updateProcess(row.id, {
            status: "stopped",
            stop_reason: "crashed",
            stopped_at: nowMs,
          });
          continue;
        }
      }

      const rowTtlMs = row.idle_ttl_ms ?? this.defaultIdleTtlMs;
      if (nowMs - row.last_active_at >= rowTtlMs) {
        await this.stopInternal(row.id, "idle_ttl_expired");
        reaped.push(row.id);
      }
    }

    await this.store.purgeExpiredProcesses(24).catch(() => {});
    return reaped;
  }

  async probeHealth(rawHealthCheck: string, timeoutMs = 2_000): Promise<HealthProbeResult> {
    const parsed = parseLoopbackHealthCheck(rawHealthCheck);
    const hosts = parsed.host === "localhost" ? ["127.0.0.1", "::1"] : [parsed.host];

    if (parsed.kind === "tcp") {
      for (const h of hosts) {
        if (await probeTcpHost(h, parsed.port, timeoutMs)) {
          return { healthy: true, target: parsed.raw, reason: "ok" };
        }
      }
      return {
        healthy: false,
        target: parsed.raw,
        reason: "connect_error",
        detail: `TCP port ${parsed.port} not accepting connections on ${hosts.join(" / ")}.`,
      };
    }

    let lastStatus: number | undefined;
    let lastErr: string | undefined;
    for (const h of hosts) {
      const res = await probeHttpHost(h, parsed.port, parsed.path ?? "/", timeoutMs);
      if (res.ok) {
        return { healthy: true, target: parsed.raw, reason: "ok", http_status: res.status };
      }
      if (res.status !== undefined) lastStatus = res.status;
      if (res.error) lastErr = res.error;
    }

    if (lastStatus !== undefined) {
      return {
        healthy: false,
        target: parsed.raw,
        reason: "http_status",
        http_status: lastStatus,
        detail: `HTTP probe returned status ${lastStatus}.`,
      };
    }

    return {
      healthy: false,
      target: parsed.raw,
      reason: "connect_error",
      detail: lastErr ?? `Unable to connect to ${parsed.raw}.`,
    };
  }

  async start(input: StartProcessInput): Promise<{
    record: ProcessRecord;
    health?: HealthProbeResult;
    provenance: RuntimeProvenance;
    tail_logs?: string;
  }> {
    const id = validateProcessId(input.id);
    const command = input.command.trim();
    if (!command) {
      throw new AppError("INVALID_INPUT", "process_control(start) requires a non-empty command.");
    }

    const args = input.args && input.args.length > 0 ? input.args : undefined;
    const safetyStr = args ? [command, ...args].join(" ") : command;
    checkCommandSafety(safetyStr);

    const cwd = await this.pathGuard.resolve(input.cwd ?? this.pathGuard.getPrimaryRoot());
    const parsedHealth = input.health_check ? parseLoopbackHealthCheck(input.health_check) : null;
    const logPath = this.resolveSafeLogPath(id);
    const idleTtlMs =
      input.idle_ttl_minutes !== undefined
        ? Math.max(1, Math.min(Math.floor(input.idle_ttl_minutes), 60)) * 60 * 1000
        : null;

    // Check whether rotation will be needed (do NOT touch disk until DB reservation succeeds)
    let shouldRotate = Boolean(input.force_rotate_log);
    if (!shouldRotate) {
      try {
        const st = await fsp.stat(logPath);
        if (st.size >= this.logMaxBytes) shouldRotate = true;
      } catch {
        // No prior log file
      }
    }

    const now = Date.now();
    const reservation = this.store.reserveProcessForStart(
      {
        id,
        pid: null,
        pgid: null,
        start_time: null,
        cwd,
        command,
        args_json: args ? JSON.stringify(args) : null,
        cmd_fingerprint: fingerprintCommand(command, args),
        health_check: parsedHealth?.raw ?? null,
        idle_ttl_ms: idleTtlMs,
        log_path: logPath,
        status: "running",
        stop_reason: null,
        started_at: now,
        last_active_at: now,
        stopped_at: null,
      },
      this.maxConcurrent,
      shouldRotate
    );

    if (!reservation.reserved) {
      if (reservation.reason === "case_collision") {
        throw new AppError(
          "INVALID_INPUT",
          `Process id "${id}" collides case-insensitively with existing process "${reservation.record?.id}".`
        );
      }
      if (reservation.reason === "already_running") {
        throw new AppError(
          "PROCESS_ALREADY_RUNNING",
          `Process "${id}" is already running (pid=${reservation.record?.pid ?? "unknown"}). Use action="restart" or action="stop" first.`
        );
      }
      throw new AppError(
        "PROCESS_LIMIT_REACHED",
        `Reached max concurrent managed processes (${this.maxConcurrent}). Stop an existing process before starting "${id}".`
      );
    }

    const runGen = reservation.record!.log_generation;

    // Rotate log AFTER reservation succeeds so rejected starts never touch live logs
    if (shouldRotate) {
      try {
        await fsp.lstat(logPath);
        await fsp.rename(logPath, `${logPath}.1`).catch(async () => {
          await fsp.rm(`${logPath}.1`, { force: true }).catch(() => {});
          await fsp.rename(logPath, `${logPath}.1`);
        });
      } catch {
        // No prior file to rotate
      }
    }

    const openFlags =
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      fs.constants.O_WRONLY |
      (process.platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number"
        ? fs.constants.O_NOFOLLOW
        : 0);

    let logFd: number | null = null;
    let child: ChildProcess;
    try {
      logFd = fs.openSync(logPath, openFlags, 0o600);
      const spec = args ? { bin: command, args } : buildShellSpawnSpec(command);
      child = spawnInProcessGroup(spec.bin, spec.args, {
        cwd,
        env: process.env,
        stdio: ["ignore", logFd, logFd],
      });
    } catch (err) {
      this.store.updateProcess(id, {
        status: "stopped",
        stop_reason: "crashed",
        stopped_at: Date.now(),
      });
      throw err;
    } finally {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {
          // ignore
        }
        logFd = null;
      }
    }

    const pid = child.pid ?? null;
    // Persist pid synchronously immediately after spawn before any await
    if (pid !== null) {
      this.store.updateProcess(id, { pid, pgid: pid });
    } else {
      this.store.updateProcess(id, {
        status: "stopped",
        stop_reason: "crashed",
        stopped_at: Date.now(),
      });
      throw new AppError("INTERNAL_ERROR", `Failed to obtain PID when spawning "${id}".`);
    }

    let exitedEarly = false;
    let earlyExitCode: number | null = null;
    let earlySignal: NodeJS.Signals | null = null;

    this.activeChildren.set(id, child);
    const markCrashed = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitedEarly) return;
      exitedEarly = true;
      earlyExitCode = code;
      earlySignal = signal;
      this.activeChildren.delete(id);
      const current = this.store.getProcess(id);
      if (current && current.log_generation === runGen && current.status !== "stopped") {
        this.store.updateProcess(id, {
          status: "stopped",
          stop_reason: "crashed",
          stopped_at: Date.now(),
        });
      }
    };
    child.once("exit", (code, signal) => markCrashed(code, signal));
    child.once("error", () => markCrashed(null, null));

    const osIdentity = await queryOsProcessIdentity(pid);
    if (!exitedEarly) {
      this.store.updateProcess(id, {
        pgid: osIdentity.pgid ?? pid,
        start_time: osIdentity.startTime ?? null,
      });
    }

    let healthResult: HealthProbeResult | undefined;
    if (parsedHealth) {
      const readyTimeoutMs = Math.max(1_000, Math.min(input.ready_timeout_ms ?? 15_000, 60_000));
      const deadline = Date.now() + readyTimeoutMs;
      let backoffMs = 250;

      while (Date.now() < deadline) {
        if (exitedEarly) {
          const owner = await inspectPortOwnerBestEffort(parsedHealth.port);
          healthResult = {
            healthy: false,
            target: parsedHealth.raw,
            reason: owner ? "port_collision" : "early_exit",
            detail: `Process exited during startup (code=${earlyExitCode ?? "null"}, signal=${earlySignal ?? "null"}).`,
            ...(owner ? { port_owner: owner } : {}),
          };
          break;
        }

        const remaining = deadline - Date.now();
        const probe = await this.probeHealth(parsedHealth.raw, Math.min(2_000, Math.max(200, remaining)));
        if (probe.healthy) {
          healthResult = probe;
          break;
        }
        healthResult = probe;

        const afterProbe = deadline - Date.now();
        if (afterProbe <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(backoffMs, afterProbe)));
        backoffMs = Math.min(2_000, backoffMs * 2);
      }

      if (healthResult && !healthResult.healthy && healthResult.reason !== "early_exit" && !healthResult.port_owner) {
        const owner = await inspectPortOwnerBestEffort(parsedHealth.port);
        if (owner) {
          healthResult.port_owner = owner;
        }
      }
    }

    const updated = this.store.getProcess(id) ?? reservation.record!;
    let tailLogs: string | undefined;
    if (exitedEarly || (healthResult && !healthResult.healthy)) {
      const logSnap = await this.readLogs({ id, tail_lines: 30, max_chars: 3_000 }, false);
      tailLogs = logSnap.output;
    }

    return {
      record: updated,
      ...(healthResult ? { health: healthResult } : {}),
      provenance: this.getProvenance(),
      ...(tailLogs ? { tail_logs: tailLogs } : {}),
    };
  }

  private async stopInternal(
    id: string,
    reason: "manual_stop" | "idle_ttl_expired"
  ): Promise<ProcessRecord> {
    const safeId = validateProcessId(id);
    const existing = this.store.getProcess(safeId);
    if (!existing) {
      throw new AppError("PROCESS_NOT_FOUND", `Process "${safeId}" not found.`);
    }

    if (existing.status === "stopped") {
      return existing;
    }

    const pgid = existing.pgid ?? existing.pid;
    if (pgid !== null) {
      // Verify identity before signaling if reattached
      let safeToSignal = this.activeChildren.has(safeId);
      if (!safeToSignal && existing.pid !== null) {
        const live = await queryOsProcessIdentity(existing.pid);
        safeToSignal =
          live.alive && (!existing.start_time || !live.startTime || existing.start_time === live.startTime);
      }
      if (safeToSignal) {
        await killProcessGroup(pgid, 2_000);
      }
    }

    this.activeChildren.delete(safeId);
    const now = Date.now();
    this.store.updateProcess(safeId, {
      status: "stopped",
      stop_reason: reason,
      stopped_at: now,
    });
    return this.store.getProcess(safeId) ?? { ...existing, status: "stopped", stop_reason: reason, stopped_at: now };
  }

  async stop(id: string): Promise<ProcessRecord> {
    return this.stopInternal(id, "manual_stop");
  }

  async restart(input: {
    id: string;
    command?: string;
    args?: string[];
    cwd?: string;
    health_check?: string;
    ready_timeout_ms?: number;
  }) {
    const safeId = validateProcessId(input.id);
    const existing = this.store.getProcess(safeId);
    if (!existing && !input.command) {
      throw new AppError(
        "PROCESS_NOT_FOUND",
        `Process "${safeId}" not found and no command was provided to restart.`
      );
    }

    if (existing && existing.status !== "stopped") {
      await this.stopInternal(safeId, "manual_stop");
    }

    let inheritedArgs: string[] | undefined;
    if (input.command === undefined && existing?.args_json) {
      try {
        const parsed = JSON.parse(existing.args_json);
        if (Array.isArray(parsed)) inheritedArgs = parsed as string[];
      } catch {
        // ignore malformed json
      }
    }

    return this.start({
      id: safeId,
      command: input.command ?? existing!.command,
      args: input.command !== undefined ? input.args : (input.args ?? inheritedArgs),
      cwd: input.cwd ?? existing!.cwd,
      health_check: input.health_check ?? existing?.health_check ?? undefined,
      ready_timeout_ms: input.ready_timeout_ms,
      idle_ttl_minutes:
        existing?.idle_ttl_ms != null ? Math.round(existing.idle_ttl_ms / 60_000) : undefined,
      force_rotate_log: true,
    });
  }

  async status(id: string, healthCheckOverride?: string): Promise<{
    record: ProcessRecord | null;
    ttl_remaining_s: number | null;
    health?: HealthProbeResult;
    provenance: RuntimeProvenance;
  }> {
    const safeId = validateProcessId(id);
    let record = this.store.getProcess(safeId);

    if (record && (record.status === "running" || record.status === "orphaned_reattached")) {
      if (!this.activeChildren.has(safeId) && record.pid !== null) {
        const live = await queryOsProcessIdentity(record.pid);
        if (!live.alive) {
          this.store.updateProcess(safeId, {
            status: "stopped",
            stop_reason: "crashed",
            stopped_at: Date.now(),
          });
          record = this.store.getProcess(safeId);
        }
      }
    }

    const probeTarget = healthCheckOverride ?? record?.health_check ?? undefined;
    const health = probeTarget ? await this.probeHealth(probeTarget, 2_000) : undefined;

    const ttlRemainingS =
      record && (record.status === "running" || record.status === "orphaned_reattached")
        ? Math.max(
            0,
            Math.floor(
              (record.last_active_at + (record.idle_ttl_ms ?? this.defaultIdleTtlMs) - Date.now()) /
                1000
            )
          )
        : null;

    return {
      record,
      ttl_remaining_s: ttlRemainingS,
      ...(health ? { health } : {}),
      provenance: this.getProvenance(),
    };
  }

  list(): {
    processes: Array<ProcessRecord & { ttl_remaining_s: number | null }>;
    active_count: number;
    max_concurrent: number;
    provenance: RuntimeProvenance;
  } {
    const now = Date.now();
    const rows = this.store.listProcesses(50);
    const processes = rows.map((row) => ({
      ...row,
      ttl_remaining_s:
        row.status === "running" || row.status === "orphaned_reattached"
          ? Math.max(
              0,
              Math.floor(
                (row.last_active_at + (row.idle_ttl_ms ?? this.defaultIdleTtlMs) - now) / 1000
              )
            )
          : null,
    }));
    return {
      processes,
      active_count: this.getActiveCount(),
      max_concurrent: this.maxConcurrent,
      provenance: this.getProvenance(),
    };
  }

  async readLogs(input: ProcessLogsInput, refreshIdleTtl = true): Promise<ProcessLogsResult> {
    const safeId = validateProcessId(input.id);
    const record = this.store.getProcess(safeId);
    if (!record) {
      throw new AppError("PROCESS_NOT_FOUND", `Process "${safeId}" not found.`);
    }

    if (
      refreshIdleTtl &&
      (record.status === "running" || record.status === "orphaned_reattached")
    ) {
      this.store.updateProcess(safeId, { last_active_at: Date.now() });
    }

    const tailLines = Math.max(1, Math.min(input.tail_lines ?? 80, 300));
    const maxChars = Math.max(500, Math.min(input.max_chars ?? 8_000, 8_000));
    const rawMode = input.raw ?? false;

    let fileSize = 0;
    try {
      const st = await fsp.stat(record.log_path);
      fileSize = st.size;
    } catch {
      return {
        id: safeId,
        status: record.status,
        stop_reason: record.stop_reason,
        generation: record.log_generation,
        next_cursor: `${record.log_generation}:0`,
        truncated: false,
        dropped_bytes: 0,
        output: "(no log output yet)",
      };
    }

    let startOffset = 0;
    let truncated = false;
    let droppedBytes = 0;

    if (input.cursor) {
      const m = input.cursor.trim().match(/^(\d+):(\d+)$/);
      if (!m) {
        throw new AppError(
          "INVALID_INPUT",
          `Invalid logs cursor "${input.cursor}". Expected "<generation>:<byteOffset>".`
        );
      }
      const cursorGen = Number(m[1]);
      const cursorOffset = Number(m[2]);
      if (cursorGen < record.log_generation || cursorOffset > fileSize) {
        truncated = true;
        startOffset = Math.max(0, fileSize - 64 * 1024);
        droppedBytes = startOffset;
      } else {
        startOffset = cursorOffset;
      }
    } else {
      // Initial tail: read at most the last 64KB from disk
      const windowBytes = 64 * 1024;
      if (fileSize > windowBytes) {
        startOffset = fileSize - windowBytes;
        truncated = true;
        droppedBytes = startOffset;
      }
    }

    const bytesToRead = Math.max(0, fileSize - startOffset);
    let rawChunk = "";
    if (bytesToRead > 0) {
      const cappedRead = Math.min(bytesToRead, 256 * 1024);
      if (bytesToRead > cappedRead) {
        droppedBytes += bytesToRead - cappedRead;
        startOffset = fileSize - cappedRead;
        truncated = true;
      }
      const fh = await fsp.open(record.log_path, "r");
      try {
        const buf = Buffer.alloc(cappedRead);
        const { bytesRead } = await fh.read(buf, 0, cappedRead, startOffset);
        let slice = buf.subarray(0, bytesRead);
        // Align to next newline boundary if we jumped mid-file so we never decode mid-UTF-8
        if (startOffset > 0 && truncated) {
          const nlIdx = slice.indexOf(0x0a);
          if (nlIdx >= 0 && nlIdx + 1 < slice.length) {
            droppedBytes += nlIdx + 1;
            slice = slice.subarray(nlIdx + 1);
          }
        }
        rawChunk = slice.toString("utf8");
      } finally {
        await fh.close();
      }
    }

    let cleaned = rawMode ? rawChunk : stripAnsiAndCarriageReturns(rawChunk);
    const lines = cleaned.split("\n");
    if (lines.length > tailLines) {
      cleaned = lines.slice(lines.length - tailLines).join("\n");
      truncated = true;
    }
    if (cleaned.length > maxChars) {
      cleaned = cleaned.slice(cleaned.length - maxChars);
      truncated = true;
    }

    const keychainHint =
      this.provenance.daemon_mode === "sandbox_bridge" && KEYCHAIN_DENIAL_RE.test(cleaned)
        ? "Daemon is running in sandbox_bridge mode (no macOS Login Keychain access). Start `npm run daemon` from a host terminal or install LaunchAgent via `gemini-use service restart`."
        : undefined;

    return {
      id: safeId,
      status: record.status,
      stop_reason: record.stop_reason,
      generation: record.log_generation,
      next_cursor: `${record.log_generation}:${fileSize}`,
      truncated,
      dropped_bytes: droppedBytes,
      output: cleaned || "(no new output)",
      ...(keychainHint ? { keychain_hint: keychainHint } : {}),
    };
  }

  async shutdown(): Promise<void> {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }

    const ids = Array.from(this.activeChildren.keys());
    for (const id of ids) {
      await this.stopInternal(id, "manual_stop").catch(() => {});
    }
  }
}
