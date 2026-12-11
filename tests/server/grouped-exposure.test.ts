import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalConfigSchema } from "../../src/config/schema.js";
import { createMcpServerForRuntime, createRuntimeCore } from "../../src/server.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-grouped-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function connectTestClient(
  overrides: {
    toolExposure?: "flat" | "grouped";
    allowActions?: string[];
    denyActions?: string[];
    readOnlyMode?: boolean;
  } = {}
) {
  const dir = makeTmpDir();
  const stateDir = path.join(dir, "state");
  const config = GlobalConfigSchema.parse({
    runtime: { stateDir },
    security: { allowedRoots: [dir] },
    skills: { roots: [] },
    providers: {},
    permissions: {
      toolExposure: overrides.toolExposure ?? "grouped",
      allowActions: overrides.allowActions ?? ["*"],
      denyActions: overrides.denyActions ?? [],
      readOnlyMode: overrides.readOnlyMode ?? false,
      auditLog: true,
    },
  });

  const core = createRuntimeCore(config);
  const server = createMcpServerForRuntime(core);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  cleanups.push(async () => {
    await client.close();
    await server.close();
    await core.processRegistry.shutdown();
    await core.taskManager.shutdown();
    await core.mcpProxy.closeAll();
  });

  return { dir, stateDir, core, client };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Grouped CQRS tool exposure & server-side permissions", () => {
  it("exposes only gemini_use_read and gemini_use_write in grouped mode", async () => {
    const { client } = await connectTestClient({ toolExposure: "grouped" });
    const list = await client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    expect(names).toEqual(["gemini_use_read", "gemini_use_write"]);

    const readTool = list.tools.find((t) => t.name === "gemini_use_read")!;
    const writeTool = list.tools.find((t) => t.name === "gemini_use_write")!;
    expect(readTool.annotations?.readOnlyHint).toBe(true);
    expect(writeTool.annotations?.destructiveHint).toBe(true);
  });

  it("omits write tier when allowActions only permits read actions", async () => {
    const { client } = await connectTestClient({
      toolExposure: "grouped",
      allowActions: ["fs_read", "repo_gather"],
    });
    const list = await client.listTools();
    expect(list.tools.map((t) => t.name)).toEqual(["gemini_use_read"]);
  });

  it("executes fs_read, supports describe with redaction, and returns strict Zod self-correction hints", async () => {
    const { dir, client } = await connectTestClient({
      toolExposure: "grouped",
      denyActions: ["shell_*"],
    });

    const sampleFile = path.join(dir, "hello.txt");
    fs.writeFileSync(sampleFile, "line1\nline2\n");

    const readRes = await client.callTool({
      name: "gemini_use_read",
      arguments: { action: "fs_read", params: { path: sampleFile } },
    });
    expect(readRes.isError).toBeFalsy();
    const readText = (readRes.content as Array<{ text: string }>)[0]!.text;
    expect(readText).toContain("line1");

    // describe without action returns compact index with denied action redacted
    const indexRes = await client.callTool({
      name: "gemini_use_read",
      arguments: { action: "describe", params: {} },
    });
    const indexJson = JSON.parse((indexRes.content as Array<{ text: string }>)[0]!.text) as {
      actions: Array<{ action: string; enabled: boolean; reason?: string; signature?: string }>;
    };
    const shellEntry = indexJson.actions.find((a) => a.action === "shell_exec")!;
    expect(shellEntry).toEqual({
      action: "shell_exec",
      enabled: false,
      reason: "PERMISSION_DENIED",
    });

    // describe(action: "shell_exec") also redacts schema
    const deniedDesc = await client.callTool({
      name: "gemini_use_read",
      arguments: { action: "describe", params: { action: "shell_exec" } },
    });
    const deniedJson = JSON.parse((deniedDesc.content as Array<{ text: string }>)[0]!.text) as Record<
      string,
      unknown
    >;
    expect(deniedJson).toEqual({
      action: "shell_exec",
      enabled: false,
      reason: "PERMISSION_DENIED",
    });

    // Unknown camelCase typo (dryRun) triggers strict Zod self-correction hint
    const typoRes = await client.callTool({
      name: "gemini_use_write",
      arguments: {
        action: "fs_edit",
        params: { path: sampleFile, new_text: "x", dryRun: true },
      },
    });
    expect(typoRes.isError).toBe(true);
    const errJson = JSON.parse((typoRes.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string; details: { briefSignature: string; hint: string } };
    };
    expect(errJson.error.code).toBe("INVALID_INPUT");
    expect(errJson.error.details.briefSignature).toContain("fs_edit");
    expect(errJson.error.details.hint).toContain("describe");
  });

  it("blocks CQRS escalation (agent_status cancel=true, mcp_proxy_status refresh=true) under gemini_use_read", async () => {
    const { client } = await connectTestClient({ toolExposure: "grouped" });

    const cancelRes = await client.callTool({
      name: "gemini_use_read",
      arguments: { action: "agent_status", params: { task_id: "t-1", cancel: true } },
    });
    expect(cancelRes.isError).toBe(true);
    const cancelErr = JSON.parse((cancelRes.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string; details: { reasonCode: string } };
    };
    expect(cancelErr.error.code).toBe("PERMISSION_DENIED");
    expect(cancelErr.error.details.reasonCode).toBe("ENTRY_TIER_MISMATCH");

    const refreshRes = await client.callTool({
      name: "gemini_use_read",
      arguments: { action: "mcp_proxy_status", params: { refresh: true } },
    });
    expect(refreshRes.isError).toBe(true);
    const refreshErr = JSON.parse((refreshRes.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string; details: { reasonCode: string } };
    };
    expect(refreshErr.error.code).toBe("PERMISSION_DENIED");
    expect(refreshErr.error.details.reasonCode).toBe("ENTRY_TIER_MISMATCH");
  });

  it("enforces live readOnlyMode kill-switch across active sessions and blocks process_inspect health_check override", async () => {
    const { dir, core, client } = await connectTestClient({ toolExposure: "grouped" });
    const targetFile = path.join(dir, "a.txt");

    core.permissionEngine.setReadOnlyOverride(true);

    const writeRes = await client.callTool({
      name: "gemini_use_write",
      arguments: {
        action: "fs_edit",
        params: { path: targetFile, mode: "create", new_text: "blocked" },
      },
    });
    expect(writeRes.isError).toBe(true);
    const writeErr = JSON.parse((writeRes.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string; details: { reasonCode: string } };
    };
    expect(writeErr.error.code).toBe("PERMISSION_DENIED");
    expect(writeErr.error.details.reasonCode).toBe("READ_ONLY_MODE");

    const procRes = await client.callTool({
      name: "gemini_use_read",
      arguments: {
        action: "process_inspect",
        params: { action: "status", id: "dev", health_check: "tcp:9999" },
      },
    });
    expect(procRes.isError).toBe(true);
    const procErr = JSON.parse((procRes.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string };
    };
    expect(procErr.error.code).toBe("PERMISSION_DENIED");
  });

  it("filters statically denied tools in flat mode while keeping write tools visible during readOnlyMode", async () => {
    const { client } = await connectTestClient({
      toolExposure: "flat",
      denyActions: ["shell_*"],
      readOnlyMode: true,
    });
    const list = await client.listTools();
    const names = list.tools.map((t) => t.name);
    expect(names).not.toContain("shell_exec");
    expect(names).not.toContain("shell_batch");
    expect(names).not.toContain("agent_cancel");
    expect(names).toContain("fs_edit");
    expect(names.length).toBe(23);
  });
});
