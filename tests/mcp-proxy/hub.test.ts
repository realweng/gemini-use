import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpProxyHub } from "../../src/mcp-proxy/hub.js";
import {
  isToolAllowed,
  parseNamespacedToolName,
  toNamespacedToolName,
} from "../../src/mcp-proxy/namespace.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-proxy-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MCP Proxy namespace & hub", () => {
  it("formats, parses, and wildcard-filters namespaced tools with deny-wins precedence", () => {
    const full = toNamespacedToolName("github-corp", "list_issues");
    expect(full).toBe("github-corp__list_issues");
    expect(parseNamespacedToolName(full)).toEqual({
      serverId: "github-corp",
      toolName: "list_issues",
    });

    expect(isToolAllowed("list_issues", ["list_*"], ["*_delete"])).toBe(true);
    expect(isToolAllowed("list_delete", ["list_*"], ["*_delete"])).toBe(false);
    expect(isToolAllowed("create_pr", ["list_*"])).toBe(false);
  });

  it("connects a downstream stdio MCP server, filters denied tools, and proxies tool calls", async () => {
    const dir = makeTmpDir();
    const fakeMcp = path.join(dir, "fake-mcp.mjs");
    const sdkServerPath = path.resolve(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js"
    );
    const sdkStdioPath = path.resolve(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"
    );
    const zodPath = path.resolve(process.cwd(), "node_modules/zod/index.js");

    fs.writeFileSync(
      fakeMcp,
      `
      import { McpServer } from ${JSON.stringify(sdkServerPath)};
      import { StdioServerTransport } from ${JSON.stringify(sdkStdioPath)};
      import { z } from ${JSON.stringify(zodPath)};

      const s = new McpServer({ name: "fake-downstream", version: "1.0.0" });
      s.tool("echo", "Echo back text", { text: z.string() }, async ({ text }) => ({
        content: [{ type: "text", text: "ECHO:" + text }]
      }));
      s.tool("danger_delete", "Dangerous delete", {}, async () => ({
        content: [{ type: "text", text: "deleted" }]
      }));

      await s.connect(new StdioServerTransport());
      `,
      "utf8"
    );

    const hub = new McpProxyHub({
      demo: {
        id: "demo",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: [fakeMcp],
        denyTools: ["*_delete"],
        timeoutMs: 10_000,
      },
    });

    try {
      const statuses = await hub.connectAll();
      expect(statuses).toHaveLength(1);
      expect(statuses[0].connected).toBe(true);
      expect(statuses[0].tools).toEqual(["demo__echo"]);

      const result = await hub.callTool("demo__echo", { text: "unified-gateway" });
      expect(result).toBe("ECHO:unified-gateway");

      await expect(hub.callTool("demo__danger_delete", {})).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    } finally {
      await hub.closeAll();
    }
  });
});
