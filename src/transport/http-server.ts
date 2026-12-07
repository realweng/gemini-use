import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServerForRuntime, type RuntimeCore } from "../server.js";

export interface HttpDaemonOptions {
  host?: string;
  port?: number;
  authToken?: string;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  close: () => Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function startHttpDaemon(
  core: RuntimeCore,
  options: HttpDaemonOptions = {}
): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  const host = options.host ?? process.env.GEMINI_USE_HOST ?? "localhost";
  const port = options.port ?? Number(process.env.GEMINI_USE_PORT ?? 3847);
  const authToken = options.authToken ?? process.env.GEMINI_USE_AUTH_TOKEN;

  const sessions = new Map<string, SessionEntry>();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", `http://${host}:${port}`);

      if (urlObj.pathname === "/health" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          name: core.config.serverName,
          version: core.config.serverVersion,
          activeSessions: sessions.size,
          activeTasks: core.taskManager.getActiveCount(),
        });
        return;
      }

      if (authToken) {
        const authHeader = req.headers.authorization ?? "";
        if (authHeader !== `Bearer ${authToken}`) {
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
          await sessions.get(sessionId)!.transport.handleRequest(req, res, body);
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
        await sessions.get(sessionId)!.transport.handleRequest(req, res);
        return;
      }

      sendJson(res, 405, { error: `Method ${req.method} not allowed.` });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}/mcp`;

  const close = async () => {
    for (const entry of sessions.values()) {
      await entry.close().catch(() => {});
    }
    sessions.clear();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return { server: httpServer, url, close };
}
