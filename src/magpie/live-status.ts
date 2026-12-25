import fs from "node:fs";
import path from "node:path";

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
}

export interface LiveStatusSyncOptions {
  remotePort: number;
  targetFile?: string;
  intervalMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_LIVE_STATUS_FILE = path.resolve(
  import.meta.dirname,
  "../../magpie/page/live-status.js"
);

let activeSyncTimer: ReturnType<typeof setInterval> | null = null;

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

export async function probeLocalHealthSnapshot(
  remotePort: number,
  fetchFn: typeof fetch = fetch
): Promise<MagpieLiveStatusSnapshot> {
  const now = Date.now();
  const offline: MagpieLiveStatusSnapshot = {
    updatedAt: now,
    remotePort,
    service: {
      ok: false,
      version: null,
      authMode: null,
      readOnlyMode: false,
      keychainAccess: null,
      daemonMode: null,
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
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetchFn(`http://127.0.0.1:${remotePort}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) return offline;
    const data = (await res.json()) as Record<string, unknown>;
    if (data.ok !== true) return offline;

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
    };
  } catch {
    return offline;
  } finally {
    clearTimeout(timeout);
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
  const snapshot = await probeLocalHealthSnapshot(opts.remotePort, opts.fetchFn);
  writeLiveStatusScript(snapshot, opts.targetFile ?? DEFAULT_LIVE_STATUS_FILE);
  return snapshot;
}

export function startLiveStatusSync(opts: LiveStatusSyncOptions): () => void {
  stopLiveStatusSync();
  const intervalMs = opts.intervalMs ?? 4000;
  let inFlight = false;

  const tick = () => {
    if (inFlight) return;
    inFlight = true;
    void refreshLiveStatusSnapshot(opts).finally(() => {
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
}
