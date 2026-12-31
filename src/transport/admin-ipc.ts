import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { PermissionEngine } from "../security/permission-engine.js";
import { hardenPermissions, safeEqual, sha256Hex } from "./oauth-crypto.js";
import type { OAuthProvider } from "./oauth-provider.js";

export interface AdminIpcPaths {
  endpoint: string;
  secretPath: string;
  isNamedPipe: boolean;
}

export const MAX_POSIX_SOCKET_PATH_BYTES = 100;

export function resolveAdminIpcPaths(stateDir: string): AdminIpcPaths {
  const runDir = path.join(stateDir, "run");
  const secretPath = path.join(runDir, "admin.secret");
  if (process.platform === "win32") {
    const user = process.env.USERNAME ?? os.userInfo().username ?? "user";
    const hash = sha256Hex(`${user}:${path.resolve(stateDir)}`).slice(0, 12);
    return {
      endpoint: `\\\\.\\pipe\\gemini-use-admin-${hash}`,
      secretPath,
      isNamedPipe: true,
    };
  }
  const endpoint = path.join(runDir, "admin.sock");
  if (Buffer.byteLength(endpoint, "utf8") >= MAX_POSIX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Admin IPC socket path exceeds macOS/POSIX ${MAX_POSIX_SOCKET_PATH_BYTES}-byte limit (${Buffer.byteLength(endpoint, "utf8")} bytes): "${endpoint}". Shorten GEMINI_USE_STATE_DIR (e.g. ~/.gemini-use/state).`
    );
  }
  return {
    endpoint,
    secretPath,
    isNamedPipe: false,
  };
}

export interface AdminIpcServerHandle {
  endpoint: string;
  secretPath: string;
  close: () => Promise<void>;
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > 16 * 1024) throw new Error("Payload too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function startAdminIpcServer(params: {
  stateDir: string;
  configPath?: string;
  oauth?: OAuthProvider;
  permissionEngine?: PermissionEngine;
  getActiveSessionCount: () => number;
  onReloadMcpProxy?: (opts: { serverId?: string }) => Promise<unknown>;
}): Promise<AdminIpcServerHandle> {
  const paths = resolveAdminIpcPaths(params.stateDir);
  const runDir = path.dirname(paths.secretPath);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  hardenPermissions(runDir, true);

  if (!paths.isNamedPipe && fs.existsSync(paths.endpoint)) {
    fs.rmSync(paths.endpoint, { force: true });
  }

  const secret = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(paths.secretPath, secret, { encoding: "utf8", mode: 0o600 });
  hardenPermissions(paths.secretPath, false);

  const server = http.createServer(async (req, res) => {
    try {
      const provided = req.headers["x-gemini-admin-secret"];
      const providedStr = Array.isArray(provided) ? provided[0] ?? "" : provided ?? "";
      if (!providedStr || !safeEqual(providedStr, secret)) {
        sendJson(res, 401, { error: "Unauthorized admin IPC request" });
        return;
      }

      const urlObj = new URL(req.url ?? "/", "http://localhost");
      const p = urlObj.pathname;

      if (p === "/status" && req.method === "GET") {
        if (!params.oauth) {
          sendJson(res, 200, {
            ok: true,
            oauthEnabled: false,
            ...(params.configPath ? { configPath: params.configPath } : {}),
            activeSessions: params.getActiveSessionCount(),
            ...(params.permissionEngine ? { permissions: params.permissionEngine.getSnapshot() } : {}),
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          oauthEnabled: true,
          ...(params.configPath ? { configPath: params.configPath } : {}),
          publicUrl: params.oauth.publicUrl,
          mcpUrl: params.oauth.mcpResourceUrl,
          activeSessions: params.getActiveSessionCount(),
          pairing: params.oauth.getPairingSnapshot(),
          clients: params.oauth.store.listClients().map((c) => ({
            clientId: c.clientId,
            clientName: c.clientName,
            createdAt: c.createdAt,
            revokedAt: c.revokedAt,
            activeFamilies: c.activeFamilies,
          })),
          ...(params.permissionEngine ? { permissions: params.permissionEngine.getSnapshot() } : {}),
        });
        return;
      }

      if (p === "/permissions" && req.method === "GET") {
        if (!params.permissionEngine) {
          sendJson(res, 404, { error: "Permission engine is not configured" });
          return;
        }
        sendJson(res, 200, params.permissionEngine.getSnapshot());
        return;
      }

      if (p === "/permissions/readonly" && req.method === "POST") {
        if (!params.permissionEngine) {
          sendJson(res, 404, { error: "Permission engine is not configured" });
          return;
        }
        const body = await readJson(req);
        if (typeof body.enabled !== "boolean") {
          sendJson(res, 400, { error: "enabled (boolean) is required" });
          return;
        }
        const snapshot = params.permissionEngine.setReadOnlyOverride(body.enabled);
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }

      if (p === "/pair/open" && req.method === "POST") {
        if (!params.oauth) {
          sendJson(res, 404, { error: "OAuth is not enabled on this daemon" });
          return;
        }
        const body = await readJson(req);
        const ttlSec = typeof body.ttlSec === "number" ? body.ttlSec : undefined;
        const opened = params.oauth.openPairingWindow(ttlSec);
        sendJson(res, 200, opened);
        return;
      }

      if (p === "/pair/close" && req.method === "POST") {
        if (!params.oauth) {
          sendJson(res, 404, { error: "OAuth is not enabled on this daemon" });
          return;
        }
        params.oauth.closePairingWindow();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (p === "/revoke" && req.method === "POST") {
        if (!params.oauth) {
          sendJson(res, 404, { error: "OAuth is not enabled on this daemon" });
          return;
        }
        const body = await readJson(req);
        const clientId = typeof body.clientId === "string" ? body.clientId : "";
        if (!clientId) {
          sendJson(res, 400, { error: "clientId is required" });
          return;
        }
        const revokedFamilies = params.oauth.revokeClient(clientId);
        sendJson(res, 200, { ok: true, revokedFamilies: revokedFamilies.length });
        return;
      }

      if (p === "/revoke-all" && req.method === "POST") {
        if (!params.oauth) {
          sendJson(res, 404, { error: "OAuth is not enabled on this daemon" });
          return;
        }
        const body = await readJson(req);
        const keepClients = body.keepClients === true;
        const result = params.oauth.revokeAll(keepClients);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (p === "/mcp-proxy/reload" && req.method === "POST") {
        if (!params.onReloadMcpProxy) {
          sendJson(res, 404, { error: "MCP proxy reload is not supported on this daemon" });
          return;
        }
        const body = await readJson(req);
        const serverId =
          typeof body.serverId === "string" && body.serverId.trim().length > 0
            ? body.serverId.trim()
            : undefined;
        const result = await params.onReloadMcpProxy({ serverId });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { error: "Unknown admin IPC route" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });

  if (!paths.isNamedPipe) {
    hardenPermissions(paths.endpoint, false);
  }

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(paths.secretPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    if (!paths.isNamedPipe) {
      try {
        fs.rmSync(paths.endpoint, { force: true });
      } catch {
        // Ignore cleanup error
      }
    }
  };

  return { endpoint: paths.endpoint, secretPath: paths.secretPath, close };
}

export async function callAdminIpc<T = Record<string, unknown>>(
  stateDir: string,
  method: "GET" | "POST",
  routePath: string,
  body?: Record<string, unknown>,
  options?: { timeoutMs?: number }
): Promise<T> {
  const paths = resolveAdminIpcPaths(stateDir);
  if (!fs.existsSync(paths.secretPath)) {
    throw new Error(
      `Admin IPC secret not found at ${paths.secretPath}. Is the gemini-use daemon running?`
    );
  }
  const secret = fs.readFileSync(paths.secretPath, "utf8").trim();
  const payload = body ? JSON.stringify(body) : undefined;
  const timeoutMs = options?.timeoutMs ?? 5_000;

  return new Promise<T>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: paths.endpoint,
        path: routePath,
        method,
        headers: {
          "x-gemini-admin-secret": secret,
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text) as T & { error?: string };
            if ((res.statusCode ?? 500) >= 400) {
              reject(new Error(parsed.error ?? `Admin IPC error (${res.statusCode})`));
              return;
            }
            resolve(parsed);
          } catch {
            reject(new Error(`Invalid Admin IPC response (${res.statusCode}): ${text}`));
          }
        });
      }
    );
    req.on("error", (err) => {
      reject(
        new Error(
          `Cannot connect to gemini-use daemon Admin IPC (${paths.endpoint}): ${err.message}`
        )
      );
    });
    req.on("timeout", () => {
      req.destroy(new Error("Admin IPC request timed out"));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
