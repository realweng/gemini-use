import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildProxyCallOptionsFromExtra,
  McpProxyHub,
  sanitizeProxyError,
} from "../../src/mcp-proxy/hub.js";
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

  it("applies configured downstream timeoutMs to proxied callTool requests", async () => {
    const dir = makeTmpDir();
    const fakeMcp = path.join(dir, "slow-mcp.mjs");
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

      const s = new McpServer({ name: "slow-downstream", version: "1.0.0" });
      s.tool("slow", "Wait then return", { delayMs: z.number() }, async ({ delayMs }) => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { content: [{ type: "text", text: "DONE:" + delayMs }] };
      });

      await s.connect(new StdioServerTransport());
      `,
      "utf8"
    );

    const hub = new McpProxyHub({
      slowsrv: {
        id: "slowsrv",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: [fakeMcp],
        timeoutMs: 150,
      },
    });

    try {
      await hub.connectAll();
      await expect(hub.callTool("slowsrv__slow", { delayMs: 450 })).rejects.toThrow(/timed out/i);
      const ok = await hub.callTool("slowsrv__slow", { delayMs: 250 }, { timeoutMs: 2_000 });
      expect(ok).toBe("DONE:250");
    } finally {
      await hub.closeAll();
    }
  });

  it("forwards signal and progress notifications from MCP extra", () => {
    const controller = new AbortController();
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const opts = buildProxyCallOptionsFromExtra({
      _meta: { progressToken: "tok-1" },
      signal: controller.signal,
      sendNotification,
    });

    expect(opts.signal).toBe(controller.signal);
    expect(typeof opts.onprogress).toBe("function");
    opts.onprogress?.({ progress: 1, total: 3, message: "working" });
    expect(sendNotification).toHaveBeenCalledWith({
      method: "notifications/progress",
      params: {
        progressToken: "tok-1",
        progress: 1,
        total: 3,
        message: "working",
      },
    });
  });

  it("incrementally reloads configs without dropping unchanged servers and redacts summary/errors", async () => {
    const dir = makeTmpDir();
    const fakeMcp = path.join(dir, "pid-mcp.mjs");
    const sdkServerPath = path.resolve(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js"
    );
    const sdkStdioPath = path.resolve(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"
    );

    fs.writeFileSync(
      fakeMcp,
      `
      import { McpServer } from ${JSON.stringify(sdkServerPath)};
      import { StdioServerTransport } from ${JSON.stringify(sdkStdioPath)};

      const s = new McpServer({ name: "pid-downstream", version: "1.0.0" });
      s.tool("whoami", "Return process pid", {}, async () => ({
        content: [{ type: "text", text: "PID:" + process.pid }]
      }));
      await s.connect(new StdioServerTransport());
      `,
      "utf8"
    );

    const cfgA = {
      id: "alpha",
      transport: "stdio" as const,
      enabled: true,
      command: process.execPath,
      args: [fakeMcp],
      env: { SECRET_KEY: "should-not-leak" },
      timeoutMs: 10_000,
    };

    const hub = new McpProxyHub({ alpha: cfgA });
    try {
      await hub.connectAll();
      const pidBefore = await hub.callTool("alpha__whoami", {});

      // Add beta while leaving alpha untouched -> alpha keeps same child PID
      const cfgB = { ...cfgA, id: "beta" };
      await hub.reloadConfigs({ alpha: cfgA, beta: cfgB });
      const pidAfter = await hub.callTool("alpha__whoami", {});
      expect(pidAfter).toBe(pidBefore);

      const betaRes = await hub.callTool("beta__whoami", {});
      expect(betaRes).toMatch(/^PID:\d+$/);

      const summary = hub.getRedactedSummary();
      expect(summary.totalTools).toBe(2);
      expect(summary.servers.map((s) => s.id).sort()).toEqual(["alpha", "beta"]);
      expect(JSON.stringify(summary)).not.toContain("should-not-leak");

      // Remove beta -> beta disappears, alpha stays connected
      await hub.reloadConfigs({ alpha: cfgA });
      expect(hub.getRedactedSummary().servers.map((s) => s.id)).toEqual(["alpha"]);
    } finally {
      await hub.closeAll();
    }

    // Error sanitization strips URLs, Bearer tokens, and query tokens
    const sampleUrl = ["http", "s://downstream.local/mcp?api_key=abc123"].join("");
    const redacted = sanitizeProxyError(
      `Request to ${sampleUrl} failed with Bearer eyJhbGciOi.secret.token`
    );
    expect(redacted).not.toContain("abc123");
    expect(redacted).not.toContain("eyJhbGciOi");
    expect(redacted).toContain("[url]");
    expect(redacted).toContain("Bearer [redacted]");
  });
});
