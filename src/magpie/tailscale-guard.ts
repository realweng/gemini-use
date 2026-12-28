import http from "node:http";
import { callAdminIpc } from "../transport/admin-ipc.js";
import type { RemoteSavedConfig } from "../transport/oauth-types.js";
import { getAutoStartServiceStatus, loadRemoteConfig } from "../transport/service-manager.js";
import { checkPortExposedByFunnel, detectTailscaleFunnel } from "../transport/tailscale.js";

export type TailscaleGuardFailureCode =
  | "TAILSCALE_NOT_CONFIGURED"
  | "NON_TAILSCALE_MODE"
  | "OAUTH_DAEMON_NOT_READY"
  | "FUNNEL_INACTIVE";

export interface TailscaleGuardReady {
  ready: true;
  publicUrl: string;
  mcpUrl: string;
  port: number;
  funnelPort: number;
  tailscaleBin?: string;
}

export interface TailscaleGuardNotReady {
  ready: false;
  code: TailscaleGuardFailureCode;
  message: string;
  nextSteps: string[];
  details?: Record<string, unknown>;
}

export type TailscaleGuardResult = TailscaleGuardReady | TailscaleGuardNotReady;

export interface TailscaleGuardDeps {
  loadRemoteConfig?: (stateDir: string) => RemoteSavedConfig | null;
  checkHealth?: (port: number) => Promise<{ ok: boolean; authMode?: string; detail?: string }>;
  checkFunnel?: (
    port: number,
    tailscaleBin?: string
  ) => Promise<{ status: "active" | "inactive" | "error"; exposedPorts: number[]; detail?: string }>;
}

interface CacheEntry {
  key: string;
  expiresAt: number;
  result: TailscaleGuardReady;
}

const GUARD_CACHE_TTL_MS = 15_000;
let cachedReady: CacheEntry | null = null;

export function clearTailscaleGuardCache(): void {
  cachedReady = null;
}

export function isTailscaleHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    return parsed.hostname.toLowerCase().endsWith(".ts.net");
  } catch {
    return false;
  }
}

async function defaultCheckHealth(
  port: number
): Promise<{ ok: boolean; authMode?: string; detail?: string }> {
  const healthUrl = `http://127.0.0.1:${port}/health`;
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        timeout: 2_500,
        headers: { Connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            resolve({ ok: false, detail: `HTTP ${status} from ${healthUrl}` });
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              ok?: unknown;
              name?: unknown;
              authMode?: unknown;
            };
            if (body.ok !== true || body.name !== "gemini-use") {
              resolve({ ok: false, detail: `Unexpected health payload from ${healthUrl}` });
              return;
            }
            resolve({
              ok: true,
              authMode: typeof body.authMode === "string" ? body.authMode : undefined,
            });
          } catch {
            resolve({ ok: false, detail: `Invalid JSON from ${healthUrl}` });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => {
      resolve({
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    });
  });
}

export async function verifyTailscaleRemoteReady(
  stateDir: string,
  options: { forceRefresh?: boolean; deps?: TailscaleGuardDeps } = {}
): Promise<TailscaleGuardResult> {
  const deps = options.deps;
  const loadRemote = deps?.loadRemoteConfig ?? loadRemoteConfig;
  const checkHealth = deps?.checkHealth ?? defaultCheckHealth;
  const checkFunnel = deps?.checkFunnel ?? checkPortExposedByFunnel;

  const saved = loadRemote(stateDir);
  if (!saved) {
    cachedReady = null;
    return {
      ready: false,
      code: "TAILSCALE_NOT_CONFIGURED",
      message:
        "Gemini Use Magpie plugin requires Tailscale Funnel + OAuth 2.0 mode, but no remote configuration was found.",
      nextSteps: [
        "Open the Gemini Use sidebar page in Magpie for the Tailscale setup guide.",
        "Run `gemini-use remote init` (or `node dist/index.js remote init`) to enable Tailscale Funnel + OAuth 2.0.",
        "Run `gemini-use oauth pair` (or call `oauth_pair`) to pair Gemini App / remote MCP clients.",
      ],
    };
  }

  if (saved.mode !== "tailscale" || !isTailscaleHttpsUrl(saved.publicUrl)) {
    cachedReady = null;
    return {
      ready: false,
      code: "NON_TAILSCALE_MODE",
      message: `Gemini Use Magpie plugin only allows Tailscale Funnel mode (mode="tailscale" with a https://*.ts.net URL). Found mode="${saved.mode}", publicUrl="${saved.publicUrl}".`,
      nextSteps: [
        "Run `gemini-use remote disable` and re-initialize with `gemini-use remote init` (without `--public-url`).",
      ],
      details: { mode: saved.mode, publicUrl: saved.publicUrl },
    };
  }

  const cacheKey = `${stateDir}|${saved.publicUrl}|${saved.port}|${saved.funnelPort ?? 443}`;
  if (!options.forceRefresh && !deps && cachedReady && cachedReady.key === cacheKey && cachedReady.expiresAt > Date.now()) {
    return cachedReady.result;
  }

  const health = await checkHealth(saved.port);
  if (!health.ok || health.authMode !== "oauth") {
    cachedReady = null;
    return {
      ready: false,
      code: "OAUTH_DAEMON_NOT_READY",
      message: `Gemini Use OAuth daemon is not ready on 127.0.0.1:${saved.port} (authMode=${health.authMode ?? "unknown"}).`,
      nextSteps: [
        "Run `gemini-use service restart` or `gemini-use remote init` to start the OAuth daemon.",
        "Run `gemini-use remote doctor` (or call `remote_status`) for full diagnostics.",
      ],
      details: { port: saved.port, health },
    };
  }

  const funnel = await checkFunnel(saved.port, saved.tailscaleBin);
  if (funnel.status !== "active") {
    cachedReady = null;
    return {
      ready: false,
      code: "FUNNEL_INACTIVE",
      message: `Tailscale Funnel is not actively exposing local OAuth port ${saved.port} (status=${funnel.status}).`,
      nextSteps: [
        "Ensure Tailscale is signed in with MagicDNS, HTTPS, and Funnel ACL enabled.",
        "Run `gemini-use remote init` to re-enable Tailscale Funnel.",
      ],
      details: { port: saved.port, funnel },
    };
  }

  const readyResult: TailscaleGuardReady = {
    ready: true,
    publicUrl: saved.publicUrl,
    mcpUrl: `${saved.publicUrl.replace(/\/+$/, "")}/mcp`,
    port: saved.port,
    funnelPort: saved.funnelPort ?? 443,
    tailscaleBin: saved.tailscaleBin,
  };

  if (!deps) {
    cachedReady = {
      key: cacheKey,
      expiresAt: Date.now() + GUARD_CACHE_TTL_MS,
      result: readyResult,
    };
  }

  return readyResult;
}

export async function getTailscaleStatus(
  stateDir: string,
  defaultRemotePort: number,
  options: { forceRefresh?: boolean; deps?: TailscaleGuardDeps } = {}
): Promise<Record<string, unknown>> {
  const saved = (options.deps?.loadRemoteConfig ?? loadRemoteConfig)(stateDir);
  const targetPort = saved?.port ?? defaultRemotePort;
  const targetFunnelPort = saved?.funnelPort ?? 443;

  const guard = await verifyTailscaleRemoteReady(stateDir, {
    forceRefresh: options.forceRefresh ?? true,
    deps: options.deps,
  });

  if (options.deps) {
    return {
      mode: "tailscale-only",
      guard,
      savedRemote: saved
        ? {
            mode: saved.mode,
            publicUrl: saved.publicUrl,
            port: saved.port,
            funnelPort: saved.funnelPort ?? 443,
            updatedAt: saved.updatedAt,
          }
        : null,
    };
  }

  const [tsDetect, serviceStatus] = await Promise.all([
    detectTailscaleFunnel(targetPort, targetFunnelPort, saved?.tailscaleBin).catch((err) => ({
      error: err instanceof Error ? err.message : String(err),
    })),
    getAutoStartServiceStatus().catch((err) =>
      err instanceof Error ? err.message : String(err)
    ),
  ]);

  let adminIpc: Record<string, unknown> = { reachable: false };
  try {
    const status = await callAdminIpc<Record<string, unknown>>(stateDir, "GET", "/status");
    adminIpc = {
      reachable: true,
      oauthEnabled: status.oauthEnabled,
      publicUrl: status.publicUrl,
      mcpUrl: status.mcpUrl,
      activeSessions: status.activeSessions,
      pairing: status.pairing,
      clientsCount: Array.isArray(status.clients) ? status.clients.length : 0,
      permissions: status.permissions,
    };
  } catch {
    adminIpc = { reachable: false };
  }

  return {
    mode: "tailscale-only",
    guard,
    savedRemote: saved
      ? {
          mode: saved.mode,
          publicUrl: saved.publicUrl,
          port: saved.port,
          funnelPort: saved.funnelPort ?? 443,
          updatedAt: saved.updatedAt,
        }
      : null,
    serviceStatus,
    tailscale: tsDetect,
    adminIpc,
  };
}

export async function openTailscalePairing(
  stateDir: string,
  ttlSec = 300,
  options: { deps?: TailscaleGuardDeps } = {}
): Promise<Record<string, unknown>> {
  const clampedTtl = Math.min(900, Math.max(30, Math.round(ttlSec)));
  const guard = await verifyTailscaleRemoteReady(stateDir, {
    forceRefresh: true,
    deps: options.deps,
  });
  if (!guard.ready) {
    return {
      ok: false,
      error: guard.code,
      message: guard.message,
      nextSteps: guard.nextSteps,
      details: guard.details,
    };
  }

  const res = await callAdminIpc<{
    passcode: string;
    expiresAt: number;
    publicUrl: string;
    mcpUrl: string;
  }>(stateDir, "POST", "/pair/open", { ttlSec: clampedTtl });

  const expiresInSec = Math.max(1, Math.round((res.expiresAt - Date.now()) / 1000));
  return {
    ok: true,
    mode: "tailscale-only",
    mcpUrl: res.mcpUrl,
    passcode: res.passcode,
    expiresInSec,
    instructions: [
      `In Gemini Desktop: Customize -> Connected Apps -> + Custom -> paste ${res.mcpUrl}`,
      `Enter the one-time passcode (${res.passcode}) on the browser approval page.`,
      "The pairing window closes automatically after 1 successful approval.",
    ],
  };
}

export async function revokeTailscaleOAuth(
  stateDir: string,
  options: { reopenPairing?: boolean; ttlSec?: number; deps?: TailscaleGuardDeps } = {}
): Promise<Record<string, unknown>> {
  const guard = await verifyTailscaleRemoteReady(stateDir, {
    forceRefresh: true,
    deps: options.deps,
  });
  if (!guard.ready) {
    return {
      ok: false,
      error: guard.code,
      message: guard.message,
      nextSteps: guard.nextSteps,
      details: guard.details,
    };
  }

  // When immediately re-pairing, keep client_id registrations (while revoking all tokens & active sessions)
  // so clients like Gemini Desktop that cache client_id per MCP URL can re-authenticate without 400/1162 errors.
  // Full revoke-only (`reopenPairing: false`) wipes both tokens and clients.
  const keepClients = options.reopenPairing === true;
  const revoked = await callAdminIpc<{
    ok: boolean;
    revokedTokens: number;
    revokedClients: number;
  }>(stateDir, "POST", "/revoke-all", { keepClients });

  if (!options.reopenPairing) {
    return {
      ok: true,
      mode: "tailscale-only",
      revokedTokens: revoked.revokedTokens,
      revokedClients: revoked.revokedClients,
      reopenedPairing: false,
      mcpUrl: guard.mcpUrl,
      nextSteps: [
        "All existing remote OAuth tokens and clients have been revoked and active sessions disconnected.",
        "Call `oauth_pair` (or click the pairing button on the Gemini Use Magpie page) whenever you want to pair a client again.",
      ],
    };
  }

  const clampedTtl = Math.min(900, Math.max(30, Math.round(options.ttlSec ?? 300)));
  const opened = await callAdminIpc<{
    passcode: string;
    expiresAt: number;
    publicUrl: string;
    mcpUrl: string;
  }>(stateDir, "POST", "/pair/open", { ttlSec: clampedTtl });

  const expiresInSec = Math.max(1, Math.round((opened.expiresAt - Date.now()) / 1000));
  return {
    ok: true,
    mode: "tailscale-only",
    revokedTokens: revoked.revokedTokens,
    revokedClients: revoked.revokedClients,
    reopenedPairing: true,
    mcpUrl: opened.mcpUrl,
    passcode: opened.passcode,
    expiresInSec,
    instructions: [
      "All previous OAuth tokens and clients were revoked and active remote MCP sessions were disconnected.",
      `In Gemini Desktop: re-authenticate or re-add under Customize -> Connected Apps -> + Custom using ${opened.mcpUrl}`,
      `Enter the new one-time passcode (${opened.passcode}) on the browser approval page.`,
    ],
  };
}
