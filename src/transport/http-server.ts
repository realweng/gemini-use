import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadGlobalConfig } from "../config/loader.js";
import { createMcpServerForRuntime, type RuntimeCore } from "../server.js";
import { startAdminIpcServer, type AdminIpcServerHandle } from "./admin-ipc.js";
import { safeEqual } from "./oauth-crypto.js";
import type { OAuthProvider } from "./oauth-provider.js";

export interface HttpDaemonOptions {
  host?: string;
  port?: number;
  authToken?: string;
  oauth?: OAuthProvider;
  stateDir?: string;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  familyId?: string;
  close: () => Promise<void>;
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function hasProxyHeaders(req: IncomingMessage): boolean {
  return Boolean(
    req.headers["x-forwarded-for"] ||
      req.headers["x-forwarded-host"] ||
      req.headers["x-forwarded-proto"] ||
      req.headers["forwarded"] ||
      req.headers["cf-connecting-ip"] ||
      req.headers["tailscale-user-login"] ||
      req.headers["tailscale-funnel-request"]
  );
}

function isAllowedHostHeader(
  hostHeader: string | undefined,
  actualPort: number,
  publicHost?: string
): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  if (publicHost && h === publicHost.toLowerCase()) return true;
  const allowedLocal = new Set([
    `localhost:${actualPort}`,
    `127.0.0.1:${actualPort}`,
    `[::1]:${actualPort}`,
    "localhost",
    "127.0.0.1",
    "[::1]",
  ]);
  return allowedLocal.has(h);
}

const MAX_MCP_BODY_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_BODY_READ_TIMEOUT_MS = 30_000;

class BodyReadError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_MCP_BODY_BYTES,
  timeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          req.destroy();
        }, timeoutMs)
      : null;
  timer?.unref();

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new BodyReadError(413, "Payload Too Large");
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (timedOut) {
      throw new BodyReadError(408, "Request Timeout");
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (timedOut) {
    throw new BodyReadError(408, "Request Timeout");
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new BodyReadError(400, "Invalid JSON request body");
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(body));
}

export async function startHttpDaemon(
  core: RuntimeCore,
  options: HttpDaemonOptions = {}
): Promise<{
  server: http.Server;
  url: string;
  adminIpcEndpoint?: string;
  closeFamilySessions: (familyId: string) => void;
  closeAllOAuthSessions: () => void;
  close: () => Promise<void>;
}> {
  const defaultHost = "127.0.0.1";
  const host = options.host ?? process.env.GEMINI_USE_HOST ?? defaultHost;
  const defaultPort = options.oauth ? 3847 : 3848;
  const port = options.port ?? Number(process.env.GEMINI_USE_PORT ?? defaultPort);
  const authToken = options.authToken ?? process.env.GEMINI_USE_AUTH_TOKEN;
  const oauth = options.oauth;

  const sessions = new Map<string, SessionEntry>();
  let actualPort = port;

  const closeFamilySessions = (familyId: string) => {
    for (const [sid, entry] of sessions.entries()) {
      if (entry.familyId === familyId) {
        sessions.delete(sid);
        void entry.close().catch(() => {});
      }
    }
  };

  const closeAllOAuthSessions = () => {
    for (const [sid, entry] of sessions.entries()) {
      if (entry.familyId) {
        sessions.delete(sid);
        void entry.close().catch(() => {});
      }
    }
  };

  const httpServer = http.createServer(async (req, res) => {
    try {
      // Host header guard against DNS rebinding & Host header injection
      if (oauth && !isAllowedHostHeader(req.headers.host, actualPort, oauth.publicHost)) {
        sendJson(res, 421, { error: "Misdirected Request: disallowed Host header." });
        return;
      }

      // Runtime zero-latency TOCTOU guard: block proxied / Funnel / non-loopback Host on non-OAuth local daemon
      if (!oauth && (hasProxyHeaders(req) || !isAllowedHostHeader(req.headers.host, actualPort))) {
        sendJson(res, 403, {
          error:
            "Forbidden: proxied, Funnel, or non-loopback Host requests are rejected on unauthenticated local daemon.",
        });
        return;
      }

      const urlObj = new URL(req.url ?? "/", `http://${host}:${actualPort}`);
      const isPublicHost =
        Boolean(oauth) && req.headers.host?.trim().toLowerCase() === oauth!.publicHost;
      const isDirectLocal =
        isLoopbackAddress(req.socket.remoteAddress) && !hasProxyHeaders(req) && !isPublicHost;

      if (urlObj.pathname === "/health" && req.method === "OPTIONS" && isDirectLocal) {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Allow-Private-Network": "true",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      if (urlObj.pathname === "/health" && req.method === "GET") {
        // Minimize /health output for proxied/Funnel requests; keep full identity for direct local probes
        if (!isDirectLocal) {
          sendJson(res, 200, { ok: true });
          return;
        }
        // Allow sandboxed local plugin pages (e.g. Magpie page.service iframe) to read non-secret local status
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Private-Network", "true");
        res.setHeader("Cache-Control", "no-store");
        const pairingSnap = oauth ? oauth.getPairingSnapshot() : null;
        const activeClients = oauth
          ? oauth.store.listClients().filter((c) => c.revokedAt === null)
          : [];
        const activeTokenFamilies = activeClients.reduce(
          (sum, c) => sum + (typeof c.activeFamilies === "number" ? c.activeFamilies : 0),
          0
        );
        sendJson(res, 200, {
          ok: true,
          name: core.config.serverName,
          version: core.config.serverVersion,
          authMode: oauth ? "oauth" : "none",
          publicUrl: oauth ? oauth.publicUrl : null,
          mcpUrl: oauth ? oauth.mcpResourceUrl : null,
          pairing: pairingSnap
            ? {
                state: pairingSnap.state,
                expiresAt: pairingSnap.expiresAt,
                remainingSec:
                  pairingSnap.state === "OPEN" && typeof pairingSnap.expiresAt === "number"
                    ? Math.max(0, Math.ceil((pairingSnap.expiresAt - Date.now()) / 1000))
                    : 0,
              }
            : null,
          lastOAuthError: oauth ? oauth.getLastOAuthError() : null,
          pairedClients: activeClients.length,
          activeTokenFamilies,
          clientNames: activeClients
            .map((c) => c.clientName)
            .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
            .slice(0, 5),
          toolExposure: core.permissionEngine.getToolExposure(),
          readOnlyMode: core.permissionEngine.isReadOnlyMode(),
          activeSessions: sessions.size,
          activeTasks: core.taskManager.getActiveCount(),
          activeProcesses: core.processRegistry.getActiveCount(),
          mcpProxy: core.mcpProxy.getRedactedSummary(),
          ...core.processRegistry.getProvenance(),
        });
        return;
      }

      // Delegate OAuth discovery & authorization endpoints when OAuth is enabled
      if (
        oauth &&
        (urlObj.pathname.startsWith("/.well-known/oauth-") ||
          urlObj.pathname.startsWith("/oauth/"))
      ) {
        const handled = await oauth.handleRequest(req, res, urlObj);
        if (handled) return;
      }

      // Authenticate /mcp (note: Tailscale-User-* headers are explicitly ignored for auth)
      let authenticatedFamilyId: string | undefined;
      if (oauth) {
        const authHeader = req.headers.authorization ?? "";
        const check = oauth.verifyBearerHeader(authHeader);
        if (!check.valid) {
          const hasToken = authHeader.startsWith("Bearer ");
          sendJson(
            res,
            401,
            {
              error: check.error ?? "invalid_token",
              error_description: check.errorDescription ?? "Unauthorized",
            },
            {
              "WWW-Authenticate": oauth.getWwwAuthenticateHeader(hasToken),
              "Cache-Control": "no-store",
            }
          );
          return;
        }
        authenticatedFamilyId = check.familyId;
      } else if (authToken) {
        const authHeader = req.headers.authorization ?? "";
        const provided = authHeader.startsWith("Bearer ")
          ? authHeader.slice("Bearer ".length).trim()
          : "";
        if (!provided || !safeEqual(provided, authToken)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
      }

      if (urlObj.pathname !== "/mcp") {
        sendJson(res, 404, { error: "Not found. Use /mcp or /health." });
        return;
      }

      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

      if (req.method === "POST") {
        const body = await readJsonBody(req);

        if (sessionId && sessions.has(sessionId)) {
          const entry = sessions.get(sessionId)!;
          if (oauth && entry.familyId !== authenticatedFamilyId) {
            sendJson(res, 403, {
              error: "Forbidden: MCP session belongs to a different authenticated principal.",
            });
            return;
          }
          await entry.transport.handleRequest(req, res, body);
          return;
        }

        if (sessionId && !sessions.has(sessionId)) {
          sendJson(res, 404, { error: `Unknown MCP session: ${sessionId}` });
          return;
        }

        // New stateful session bound to the shared RuntimeCore
        const mcpServer = createMcpServerForRuntime(core);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, {
              transport,
              familyId: authenticatedFamilyId,
              close: async () => {
                await transport.close();
                await mcpServer.close();
              },
            });
          },
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        if (!sessionId || !sessions.has(sessionId)) {
          sendJson(res, 400, { error: "Missing or invalid mcp-session-id header." });
          return;
        }
        const entry = sessions.get(sessionId)!;
        if (oauth && entry.familyId !== authenticatedFamilyId) {
          sendJson(res, 403, {
            error: "Forbidden: MCP session belongs to a different authenticated principal.",
          });
          return;
        }
        await entry.transport.handleRequest(req, res);
        return;
      }

      sendJson(res, 405, { error: `Method ${req.method} not allowed.` });
    } catch (err) {
      if (!res.headersSent) {
        const status = err instanceof BodyReadError ? err.status : 500;
        sendJson(res, status, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}/mcp`;

  const stateDir = options.stateDir ?? core.config.runtime.stateDir;
  const adminIpc: AdminIpcServerHandle = await startAdminIpcServer({
    stateDir,
    configPath: core.configPath,
    oauth,
    permissionEngine: core.permissionEngine,
    getActiveSessionCount: () => sessions.size,
    onReloadMcpProxy: async ({ serverId }) => {
      const fresh = loadGlobalConfig({ configPath: core.configPath });
      core.config.mcpServers = fresh.mcpServers;
      await core.mcpProxy.reloadConfigs(fresh.mcpServers, { forceServerId: serverId });
      return core.mcpProxy.getRedactedSummary();
    },
  });

  const close = async () => {
    if (adminIpc) {
      await adminIpc.close().catch(() => {});
    }
    for (const entry of sessions.values()) {
      await entry.close().catch(() => {});
    }
    sessions.clear();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return {
    server: httpServer,
    url,
    adminIpcEndpoint: adminIpc?.endpoint,
    closeFamilySessions,
    closeAllOAuthSessions,
    close,
  };
}
