import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { resolveGlobalConfigPath } from "../config/loader.js";
import { readMcpServersRaw } from "../config/mcp-servers-store.js";
import {
  sanitizeProxyError,
  type RedactedDownstreamServerSummary,
} from "../mcp-proxy/hub.js";
import {
  inspectLocalStorage,
  readToolAuditSnapshot,
  type CleanupResult,
  type LocalStorageSnapshot,
  type ToolAuditSnapshot,
} from "./storage-audit.js";

export interface McpActionFeedback {
  at: number;
  kind: "open_editor" | "upsert" | "toggle" | "delete" | "reconnect";
  ok: boolean;
  serverId?: string;
  message?: string;
}

export interface MagpieLiveStatusSnapshot {
  updatedAt: number;
  remotePort: number;
  service: {
    ok: boolean;
    version: string | null;
    authMode: string | null;
    readOnlyMode: boolean;
    keychainAccess: boolean | null;
    daemonMode: string | null;
    probeError?: string | null;
    reconcile?: {
      autoStart: boolean;
      action: string | null;
      reason: string | null;
    } | null;
  };
  oauth: {
    pairingState: "OPEN" | "CLOSED" | "LOCKED" | null;
    pairingExpiresAt: number | null;
    remainingSec: number;
    pairedClients: number | null;
    activeTokenFamilies: number | null;
    clientNames: string[];
    authorized: boolean;
    lastOAuthError: {
      status?: number;
      error?: string;
      at?: number;
    } | null;
  };
  mcp: {
    mcpUrl: string | null;
    publicUrl: string | null;
    activeSessions: number;
    activeTasks: number;
    activeProcesses: number;
    connected: boolean;
  };
  mcpProxy: {
    toolExposure: "grouped" | "flat" | null;
    servers: RedactedDownstreamServerSummary[];
    totalTools: number;
  };
  lastMcpAction: McpActionFeedback | null;
  audit: ToolAuditSnapshot;
  storage: LocalStorageSnapshot;
  lastCleanup: CleanupResult | null;
}

export interface LiveStatusSyncOptions {
  remotePort: number;
  stateDir?: string;
  configPath?: string;
  targetFile?: string;
  intervalMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_LIVE_STATUS_FILE = path.resolve(
  import.meta.dirname,
  "../../magpie/page/live-status.js"
);
const DEFAULT_STATE_DIR = path.join(os.homedir(), ".gemini-use", "state");

let activeSyncTimer: ReturnType<typeof setInterval> | null = null;
let activeRetryTimer: ReturnType<typeof setTimeout> | null = null;
let lastCleanupResult: CleanupResult | null = null;
let lastMcpActionFeedback: McpActionFeedback | null = null;
let lastReconcileState: { autoStart: boolean; action: string | null; reason: string | null } | null = null;
let lastHealthySnapshot: MagpieLiveStatusSnapshot | null = null;
let consecutiveOfflineCount = 0;

export function recordLastCleanupResult(result: CleanupResult | null): void {
  lastCleanupResult = result;
}

export function recordLastMcpAction(feedback: McpActionFeedback | null): void {
  lastMcpActionFeedback = feedback;
}

export function recordReconcileState(
  state: { autoStart: boolean; action: string | null; reason: string | null } | null
): void {
  lastReconcileState = state;
}

export function resetLiveStatusSyncState(): void {
  lastHealthySnapshot = null;
  consecutiveOfflineCount = 0;
  lastReconcileState = null;
  lastMcpActionFeedback = null;
}

function readOfflineMcpProxySummary(configPath?: string): MagpieLiveStatusSnapshot["mcpProxy"] {
  try {
    const resolved = configPath ?? resolveGlobalConfigPath();
    const raw = readMcpServersRaw(resolved);
    const servers: RedactedDownstreamServerSummary[] = Object.values(raw).map((cfg) => ({
      id: cfg.id,
      transport: cfg.transport,
      enabled: cfg.enabled,
      connected: false,
      toolCount: 0,
    }));
    return { toolExposure: null, servers, totalTools: 0 };
  } catch {
    return { toolExposure: null, servers: [], totalTools: 0 };
  }
}

function sanitizeHealthMcpProxy(
  rawMcpProxy: unknown,
  rawToolExposure: unknown,
  configPath?: string
): MagpieLiveStatusSnapshot["mcpProxy"] {
  const toolExposure: "grouped" | "flat" | null =
    rawToolExposure === "grouped" || rawToolExposure === "flat" ? rawToolExposure : null;
  if (!rawMcpProxy || typeof rawMcpProxy !== "object") {
    return { ...readOfflineMcpProxySummary(configPath), toolExposure };
  }
  const obj = rawMcpProxy as Record<string, unknown>;
  const rawList = Array.isArray(obj.servers) ? obj.servers : [];
  const servers: RedactedDownstreamServerSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const transport = rec.transport === "stdio" ? "stdio" : rec.transport === "http" ? "http" : null;
    if (!id || !transport) continue;
    const err = sanitizeProxyError(typeof rec.error === "string" ? rec.error : undefined);
    servers.push({
      id,
      transport,
      enabled: rec.enabled !== false,
      connected: rec.connected === true,
      toolCount:
        typeof rec.toolCount === "number" && Number.isFinite(rec.toolCount)
          ? Math.max(0, Math.floor(rec.toolCount))
          : 0,
      ...(err ? { error: err } : {}),
    });
  }
  const totalTools = servers.reduce((sum, s) => sum + s.toolCount, 0);
  return { toolExposure, servers, totalTools };
}

function sanitizeLastOAuthError(
  raw: unknown
): MagpieLiveStatusSnapshot["oauth"]["lastOAuthError"] {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const error = typeof obj.error === "string" ? obj.error.slice(0, 120) : undefined;
  const status = typeof obj.status === "number" ? obj.status : undefined;
  const at = typeof obj.at === "number" ? obj.at : undefined;
  if (!error && status === undefined) return null;
  return { status, error, at };
}

function probeLoopbackHealthHttp(
  remotePort: number,
  timeoutMs = 3000
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: remotePort,
        path: "/health",
        timeout: timeoutMs,
        headers: { Connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const statusCode = res.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            resolve({ ok: false, error: `HTTP ${statusCode}` });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            resolve({ ok: true, data: parsed });
          } catch {
            resolve({ ok: false, error: "INVALID_JSON" });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("TIMEOUT"));
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      resolve({ ok: false, error: err.code || err.message || "ECONNREFUSED" });
    });
  });
}

export async function probeLocalHealthSnapshot(
  remotePort: number,
  fetchFn?: typeof fetch,
  stateDir: string = DEFAULT_STATE_DIR,
  configPath?: string
): Promise<MagpieLiveStatusSnapshot> {
  const now = Date.now();
  const audit = readToolAuditSnapshot(stateDir, 200);
  const storage = inspectLocalStorage(stateDir);
  const offlineMcpProxy = readOfflineMcpProxySummary(configPath);

  const makeOffline = (probeError: string | null): MagpieLiveStatusSnapshot => ({
    updatedAt: now,
    remotePort,
    service: {
      ok: false,
      version: null,
      authMode: null,
      readOnlyMode: false,
      keychainAccess: null,
      daemonMode: null,
      probeError,
      reconcile: lastReconcileState,
    },
    oauth: {
      pairingState: null,
      pairingExpiresAt: null,
      remainingSec: 0,
      pairedClients: null,
      activeTokenFamilies: null,
      clientNames: [],
      authorized: false,
      lastOAuthError: null,
    },
    mcp: {
      mcpUrl: null,
      publicUrl: null,
      activeSessions: 0,
      activeTasks: 0,
      activeProcesses: 0,
      connected: false,
    },
    mcpProxy: offlineMcpProxy,
    lastMcpAction: lastMcpActionFeedback,
    audit,
    storage,
    lastCleanup: lastCleanupResult,
  });

  let data: Record<string, unknown>;
  if (fetchFn) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetchFn(`http://127.0.0.1:${remotePort}/health`, {
        method: "GET",
        signal: controller.signal,
      });
      if (!res.ok) return makeOffline(`HTTP ${res.status}`);
      data = (await res.json()) as Record<string, unknown>;
    } catch (err) {
      return makeOffline(err instanceof Error ? err.message.slice(0, 80) : "FETCH_ERROR");
    } finally {
      clearTimeout(timeout);
    }
  } else {
    const probe = await probeLoopbackHealthHttp(remotePort, 3000);
    if (!probe.ok) return makeOffline(probe.error.slice(0, 80));
    data = probe.data;
  }
  if (data.ok !== true) return makeOffline("HEALTH_NOT_OK");

  try {
    const pairingObj =
      data.pairing && typeof data.pairing === "object"
        ? (data.pairing as Record<string, unknown>)
        : null;
    const rawPairingState = pairingObj?.state;
    const pairingState: "OPEN" | "CLOSED" | "LOCKED" | null =
      rawPairingState === "OPEN" || rawPairingState === "CLOSED" || rawPairingState === "LOCKED"
        ? rawPairingState
        : null;
    const pairingExpiresAt =
      typeof pairingObj?.expiresAt === "number" && Number.isFinite(pairingObj.expiresAt)
        ? pairingObj.expiresAt
        : null;
    const remainingSec =
      typeof pairingObj?.remainingSec === "number" && Number.isFinite(pairingObj.remainingSec)
        ? Math.max(0, Math.floor(pairingObj.remainingSec))
        : pairingState === "OPEN" && pairingExpiresAt
          ? Math.max(0, Math.ceil((pairingExpiresAt - now) / 1000))
          : 0;

    const pairedClients =
      typeof data.pairedClients === "number" && Number.isFinite(data.pairedClients)
        ? data.pairedClients
        : null;
    const activeTokenFamilies =
      typeof data.activeTokenFamilies === "number" && Number.isFinite(data.activeTokenFamilies)
        ? data.activeTokenFamilies
        : null;
    const clientNames = Array.isArray(data.clientNames)
      ? Array.from(
          new Set(
            data.clientNames
              .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
              .map((n) => n.trim().slice(0, 64))
          )
        ).slice(0, 5)
      : [];

    const activeSessions =
      typeof data.activeSessions === "number" && Number.isFinite(data.activeSessions)
        ? data.activeSessions
        : 0;
    const activeTasks =
      typeof data.activeTasks === "number" && Number.isFinite(data.activeTasks)
        ? data.activeTasks
        : 0;
    const activeProcesses =
      typeof data.activeProcesses === "number" && Number.isFinite(data.activeProcesses)
        ? data.activeProcesses
        : 0;

    return {
      updatedAt: now,
      remotePort,
      service: {
        ok: true,
        version: typeof data.version === "string" ? data.version : null,
        authMode: typeof data.authMode === "string" ? data.authMode : null,
        readOnlyMode: data.readOnlyMode === true,
        keychainAccess: typeof data.keychain_access === "boolean" ? data.keychain_access : null,
        daemonMode: typeof data.daemon_mode === "string" ? data.daemon_mode : null,
        probeError: null,
        reconcile: lastReconcileState,
      },
      oauth: {
        pairingState,
        pairingExpiresAt,
        remainingSec,
        pairedClients,
        activeTokenFamilies,
        clientNames,
        authorized: Boolean(
          pairedClients !== null &&
            pairedClients > 0 &&
            (activeTokenFamilies === null || activeTokenFamilies > 0)
        ),
        lastOAuthError: sanitizeLastOAuthError(data.lastOAuthError),
      },
      mcp: {
        mcpUrl: typeof data.mcpUrl === "string" && data.mcpUrl ? data.mcpUrl : null,
        publicUrl: typeof data.publicUrl === "string" && data.publicUrl ? data.publicUrl : null,
        activeSessions,
        activeTasks,
        activeProcesses,
        connected: activeSessions > 0,
      },
      mcpProxy: sanitizeHealthMcpProxy(data.mcpProxy, data.toolExposure, configPath),
      lastMcpAction: lastMcpActionFeedback,
      audit,
      storage,
      lastCleanup: lastCleanupResult,
    };
  } catch (err) {
    return makeOffline(err instanceof Error ? err.message.slice(0, 80) : "PARSE_ERROR");
  }
}

export function writeLiveStatusScript(
  snapshot: MagpieLiveStatusSnapshot,
  targetFile: string = DEFAULT_LIVE_STATUS_FILE
): boolean {
  try {
    const dir = path.dirname(targetFile);
    if (!fs.existsSync(dir)) return false;
    const serialized = JSON.stringify(snapshot).replace(/</g, "\\u003c");
    const content = `window.__GEMINI_USE_LIVE_STATUS__ = ${serialized};\n`;
    const tmpPath = `${targetFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetFile);
    return true;
  } catch {
    return false;
  }
}

export async function refreshLiveStatusSnapshot(
  opts: LiveStatusSyncOptions
): Promise<MagpieLiveStatusSnapshot> {
  const stateDir = opts.stateDir ?? DEFAULT_STATE_DIR;
  let snapshot = await probeLocalHealthSnapshot(
    opts.remotePort,
    opts.fetchFn,
    stateDir,
    opts.configPath
  );

  if (!snapshot.service.ok) {
    await new Promise((r) => setTimeout(r, 250));
    snapshot = await probeLocalHealthSnapshot(
      opts.remotePort,
      opts.fetchFn,
      stateDir,
      opts.configPath
    );
  }

  let toWrite = snapshot;
  if (snapshot.service.ok) {
    consecutiveOfflineCount = 0;
    lastHealthySnapshot = snapshot;
  } else {
    consecutiveOfflineCount += 1;
    if (
      consecutiveOfflineCount < 2 &&
      lastHealthySnapshot &&
      lastHealthySnapshot.remotePort === opts.remotePort
    ) {
      toWrite = {
        ...lastHealthySnapshot,
        updatedAt: snapshot.updatedAt,
        lastMcpAction: snapshot.lastMcpAction,
        audit: snapshot.audit,
        storage: snapshot.storage,
        lastCleanup: snapshot.lastCleanup,
      };
    } else {
      lastHealthySnapshot = null;
    }
  }

  writeLiveStatusScript(toWrite, opts.targetFile ?? DEFAULT_LIVE_STATUS_FILE);
  return toWrite;
}

export function startLiveStatusSync(opts: LiveStatusSyncOptions): () => void {
  stopLiveStatusSync();
  const intervalMs = opts.intervalMs ?? 4000;
  let inFlight = false;

  const tick = () => {
    if (inFlight) return;
    inFlight = true;
    void refreshLiveStatusSnapshot(opts)
      .then((snap) => {
        if (!snap.service.ok || consecutiveOfflineCount === 1) {
          if (activeRetryTimer) clearTimeout(activeRetryTimer);
          activeRetryTimer = setTimeout(() => {
            activeRetryTimer = null;
            tick();
          }, 1200);
          if (typeof activeRetryTimer.unref === "function") {
            activeRetryTimer.unref();
          }
        }
      })
      .finally(() => {
        inFlight = false;
      });
  };

  tick();
  activeSyncTimer = setInterval(tick, intervalMs);
  if (typeof activeSyncTimer.unref === "function") {
    activeSyncTimer.unref();
  }
  return stopLiveStatusSync;
}

export function stopLiveStatusSync(): void {
  if (activeSyncTimer) {
    clearInterval(activeSyncTimer);
    activeSyncTimer = null;
  }
  if (activeRetryTimer) {
    clearTimeout(activeRetryTimer);
    activeRetryTimer = null;
  }
}
