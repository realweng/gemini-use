import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readMcpServersRaw } from "../../src/config/mcp-servers-store.js";
import {
  startMcpEditorServer,
  type McpEditorServerHandle,
} from "../../src/magpie/mcp-editor-server.js";

const tmpDirs: string[] = [];
const handles: McpEditorServerHandle[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-mcp-editor-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("mcp-editor-server", () => {
  it("enforces CSRF token, supports full CRUD with secret preservation, and invokes onAfterMutate", async () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");
    const onAfterMutate = vi.fn().mockResolvedValue({ ok: true, reloadedDaemon: true });

    const handle = await startMcpEditorServer({
      configPath: cfgPath,
      stateDir: dir,
      readOnlyMode: false,
      idleTtlMs: 60_000,
      onAfterMutate,
      verifyConfigPathConsistency: async () => ({ ok: true }),
      getLiveServers: async () => [
        { id: "demo", transport: "http", enabled: true, connected: true, toolCount: 3 },
      ],
    });
    handles.push(handle);

    // 1. Rejects missing or wrong token
    const noTok = await fetch(`${handle.url}/api/servers`);
    expect(noTok.status).toBe(401);

    const badTok = await fetch(`${handle.url}/api/servers`, {
      headers: { "X-Gemini-Editor-Token": "wrong" },
    });
    expect(badTok.status).toBe(401);

    // 2. Creates server via POST /api/servers
    const createRes = await fetch(`${handle.url}/api/servers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gemini-Editor-Token": handle.token,
      },
      body: JSON.stringify({
        id: "demo",
        transport: "http",
        url: "https://example.com/mcp",
        headersPatch: { set: { Authorization: "Bearer secret-xyz" } },
        timeoutMs: 90_000,
      }),
    });
    expect(createRes.status).toBe(200);
    expect(onAfterMutate).toHaveBeenCalledWith({ kind: "upsert", serverId: "demo" });

    // 3. GET /api/servers returns redacted keys and live status, never the secret value
    const listRes = await fetch(`${handle.url}/api/servers`, {
      headers: { "X-Gemini-Editor-Token": handle.token },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      servers: Array<{ id: string; headerKeys: string[]; live?: { toolCount: number } }>;
    };
    expect(listBody.servers).toHaveLength(1);
    expect(listBody.servers[0].headerKeys).toEqual(["Authorization"]);
    expect(listBody.servers[0].live?.toolCount).toBe(3);
    expect(JSON.stringify(listBody)).not.toContain("secret-xyz");

    // 4. Toggle enabled -> false
    const toggleRes = await fetch(`${handle.url}/api/servers/demo/toggle`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gemini-Editor-Token": handle.token,
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    expect(readMcpServersRaw(cfgPath).demo.enabled).toBe(false);

    // 5. Delete server
    const delRes = await fetch(`${handle.url}/api/servers/demo`, {
      method: "DELETE",
      headers: { "X-Gemini-Editor-Token": handle.token },
    });
    expect(delRes.status).toBe(200);
    expect(readMcpServersRaw(cfgPath).demo).toBeUndefined();
  });

  it("blocks writes with 403 in readOnlyMode while allowing GET and reconnect", async () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");
    const onAfterMutate = vi.fn().mockResolvedValue({ ok: true, reloadedDaemon: true });

    const handle = await startMcpEditorServer({
      configPath: cfgPath,
      stateDir: dir,
      readOnlyMode: true,
      idleTtlMs: 60_000,
      onAfterMutate,
      verifyConfigPathConsistency: async () => ({ ok: true }),
    });
    handles.push(handle);

    const getRes = await fetch(`${handle.url}/api/servers`, {
      headers: { "X-Gemini-Editor-Token": handle.token },
    });
    expect(getRes.status).toBe(200);

    const writeRes = await fetch(`${handle.url}/api/servers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gemini-Editor-Token": handle.token,
      },
      body: JSON.stringify({
        id: "blocked",
        transport: "http",
        url: "https://example.com/mcp",
      }),
    });
    expect(writeRes.status).toBe(403);

    const reconRes = await fetch(`${handle.url}/api/servers/reconnect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gemini-Editor-Token": handle.token,
      },
      body: JSON.stringify({}),
    });
    expect(reconRes.status).toBe(200);
    expect(onAfterMutate).toHaveBeenCalledWith({ kind: "reconnect", serverId: undefined });
  });

  it("aborts writes with 409 when daemon configPath mismatches", async () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");

    const handle = await startMcpEditorServer({
      configPath: cfgPath,
      stateDir: dir,
      readOnlyMode: false,
      idleTtlMs: 60_000,
      verifyConfigPathConsistency: async () => ({
        ok: false,
        daemonConfigPath: "/other/config.yaml",
        message: "Daemon loaded a different config file.",
      }),
    });
    handles.push(handle);

    const res = await fetch(`${handle.url}/api/servers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gemini-Editor-Token": handle.token,
      },
      body: JSON.stringify({
        id: "mismatch",
        transport: "http",
        url: "https://example.com/mcp",
      }),
    });
    expect(res.status).toBe(409);
    expect(fs.existsSync(cfgPath)).toBe(false);
  });
});
