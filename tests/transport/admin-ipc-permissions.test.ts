import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalConfigSchema } from "../../src/config/schema.js";
import { createRuntimeCore } from "../../src/server.js";
import { callAdminIpc } from "../../src/transport/admin-ipc.js";
import { startHttpDaemon } from "../../src/transport/http-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-ipc-perm-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Admin IPC permission endpoints & /health exposure fields", () => {
  it("starts Admin IPC in non-OAuth local mode and toggles readOnlyMode live", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const config = GlobalConfigSchema.parse({
      runtime: { stateDir },
      security: { allowedRoots: [dir] },
      skills: { roots: [] },
      providers: {},
      permissions: {
        toolExposure: "grouped",
        allowActions: ["*"],
        denyActions: ["shell_*"],
        readOnlyMode: false,
        auditLog: true,
      },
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
      stateDir,
    });
    cleanups.push(() => daemon.close());

    const baseUrl = daemon.url.replace(/\/mcp$/, "");
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.toolExposure).toBe("grouped");
    expect(health.readOnlyMode).toBe(false);

    const status = await callAdminIpc<Record<string, unknown>>(stateDir, "GET", "/permissions");
    expect(status.toolExposure).toBe("grouped");
    expect(status.readOnlyMode).toBe(false);

    // Reject non-boolean payload
    await expect(
      callAdminIpc(stateDir, "POST", "/permissions/readonly", { enabled: "yes" })
    ).rejects.toThrow(/enabled \(boolean\) is required/);

    const toggled = await callAdminIpc<Record<string, unknown>>(
      stateDir,
      "POST",
      "/permissions/readonly",
      { enabled: true }
    );
    expect(toggled.ok).toBe(true);
    expect(toggled.readOnlyMode).toBe(true);
    expect(core.permissionEngine.isReadOnlyMode()).toBe(true);

    const healthAfter = (await (await fetch(`${baseUrl}/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(healthAfter.readOnlyMode).toBe(true);
  });
});
