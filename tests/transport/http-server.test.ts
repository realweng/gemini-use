import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalConfigSchema } from "../../src/config/schema.js";
import { createRuntimeCore } from "../../src/server.js";
import { readJsonBody, startHttpDaemon } from "../../src/transport/http-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-http-test-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("HTTP Daemon (non-OAuth mode)", () => {
  it("enforces static Bearer auth, exposes v0.7.0 /health fields, and validates MCP HTTP methods & payloads", async () => {
    const dir = makeTmpDir();
    const config = GlobalConfigSchema.parse({
      runtime: { stateDir: path.join(dir, "state") },
      security: { allowedRoots: [dir] },
      skills: { roots: [] },
      providers: {},
    });

    const core = createRuntimeCore(config, { isDaemonMode: true });
    cleanups.push(async () => {
      await core.processRegistry.shutdown();
      await core.taskManager.shutdown();
      await core.mcpProxy.closeAll();
    });

    const daemon = await startHttpDaemon(core, {
      host: "127.0.0.1",
      port: 0,
      authToken: "secret-static-token",
    });
    cleanups.push(() => daemon.close());

    expect(daemon.server.requestTimeout).toBe(0);
    expect(daemon.server.headersTimeout).toBe(60_000);

    const baseUrl = daemon.url.replace(/\/mcp$/, "");

    // /health returns full local identity + v0.7.0 process/provenance fields
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect(health.name).toBe("gemini-use");
    expect(health.version).toBe(config.serverVersion);
    expect(health.authMode).toBe("none");
    expect(typeof health.activeProcesses).toBe("number");
    expect(typeof health.daemon_mode).toBe("string");
    expect(typeof health.keychain_access).toBe("boolean");

    // Runtime TOCTOU guard: non-OAuth daemon rejects Funnel/proxied requests with 403 (even /health)
    const proxiedHealth = await fetch(`${baseUrl}/health`, {
      headers: { "Tailscale-Funnel-Request": "?1" },
    });
    expect(proxiedHealth.status).toBe(403);

    // Runtime TOCTOU guard: non-OAuth daemon rejects Funnel/proxied /mcp with 403
    const funnelMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-static-token",
        "Content-Type": "application/json",
        "Tailscale-Funnel-Request": "?1",
      },
      body: "{}",
    });
    expect(funnelMcp.status).toBe(403);

    const xffMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-static-token",
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.5",
      },
      body: "{}",
    });
    expect(xffMcp.status).toBe(403);

    // Missing or wrong Bearer token -> 401
    const noAuth = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    const wrongAuth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
      body: "{}",
    });
    expect(wrongAuth.status).toBe(401);

    const authHeaders = {
      Authorization: "Bearer secret-static-token",
      "Content-Type": "application/json",
    };

    // Unknown path -> 404
    const notFound = await fetch(`${baseUrl}/unknown`, { headers: authHeaders });
    expect(notFound.status).toBe(404);

    // Malformed JSON -> 400
    const badJson = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: "{bad-json",
    });
    expect(badJson.status).toBe(400);

    // Unknown mcp-session-id -> 404
    const badSession = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...authHeaders, "mcp-session-id": "nonexistent-sid" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(badSession.status).toBe(404);

    // GET / DELETE without valid session -> 400
    const badGet = await fetch(`${baseUrl}/mcp`, { method: "GET", headers: authHeaders });
    expect(badGet.status).toBe(400);

    // Unsupported method -> 405
    const badMethod = await fetch(`${baseUrl}/mcp`, { method: "PUT", headers: authHeaders });
    expect(badMethod.status).toBe(405);
  });

  it("rejects stalled POST bodies with 408 Request Timeout even when server.requestTimeout is 0", async () => {
    const stalled = new PassThrough();
    stalled.write("{\"partial\":");
    await expect(
      readJsonBody(stalled as unknown as IncomingMessage, 1024, 40)
    ).rejects.toMatchObject({ status: 408, message: "Request Timeout" });
    expect(stalled.destroyed).toBe(true);
  });
});
