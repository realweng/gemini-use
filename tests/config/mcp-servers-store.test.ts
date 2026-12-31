import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteMcpServerFromConfigFile,
  readMcpServersForEditor,
  readMcpServersRaw,
  setMcpServerEnabledInConfigFile,
  upsertMcpServerInConfigFile,
  validateMcpServerId,
} from "../../src/config/mcp-servers-store.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-mcp-store-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("mcp-servers-store", () => {
  it("validates server IDs strictly", () => {
    expect(validateMcpServerId("stitch")).toBe("stitch");
    expect(validateMcpServerId("github_corp-1.2")).toBe("github_corp-1.2");
    expect(() => validateMcpServerId("")).toThrow(/Invalid MCP server id/);
    expect(() => validateMcpServerId("../evil")).toThrow(/Invalid MCP server id/);
    expect(() => validateMcpServerId("bad space")).toThrow(/Invalid MCP server id/);
    expect(() => validateMcpServerId("-leading-dash")).toThrow(/Invalid MCP server id/);
  });

  it("preserves YAML comments and other config keys, writes with 0600, and preserves secrets on partial edits", () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      [
        "# Top-level user comment must stay intact",
        "transport:",
        "  remotePort: 3847 # inline port comment",
        "permissions:",
        "  readOnlyMode: false",
        "",
      ].join("\n"),
      "utf8"
    );

    const saved = upsertMcpServerInConfigFile(cfgPath, {
      id: "stitch",
      transport: "http",
      url: "https://stitch.googleapis.com/mcp",
      headersPatch: { set: { "X-Goog-Api-Key": "super-secret-1", "X-Org": "acme" } },
      timeoutMs: 300_000,
    });
    expect(saved.id).toBe("stitch");
    expect(saved.timeoutMs).toBe(300_000);

    // File permissions hardened to 0600 on POSIX
    if (process.platform !== "win32") {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Comments and unrelated keys preserved
    const yamlText = fs.readFileSync(cfgPath, "utf8");
    expect(yamlText).toContain("# Top-level user comment must stay intact");
    expect(yamlText).toContain("remotePort: 3847");

    // Editor read never returns secret values, only header keys
    const editorList = readMcpServersForEditor(cfgPath);
    expect(editorList).toHaveLength(1);
    expect(editorList[0].headerKeys).toEqual(["X-Goog-Api-Key", "X-Org"]);
    expect(JSON.stringify(editorList)).not.toContain("super-secret-1");

    // Partial edit with empty string keeps existing secret; remove drops specified key
    upsertMcpServerInConfigFile(cfgPath, {
      id: "stitch",
      transport: "http",
      url: "https://stitch.googleapis.com/mcp",
      headersPatch: {
        set: { "X-Goog-Api-Key": "" },
        remove: ["X-Org"],
      },
      timeoutMs: 180_000,
    });
    const rawAfter = readMcpServersRaw(cfgPath);
    expect(rawAfter.stitch.headers).toEqual({ "X-Goog-Api-Key": "super-secret-1" });
    expect(rawAfter.stitch.timeoutMs).toBe(180_000);

    // Toggle enabled state and delete
    setMcpServerEnabledInConfigFile(cfgPath, "stitch", false);
    expect(readMcpServersRaw(cfgPath).stitch.enabled).toBe(false);

    expect(deleteMcpServerFromConfigFile(cfgPath, "stitch")).toBe(true);
    expect(readMcpServersRaw(cfgPath).stitch).toBeUndefined();
    expect(deleteMcpServerFromConfigFile(cfgPath, "stitch")).toBe(false);
  });

  it("rejects non-http(s) URLs and supports stdio with env secret preservation", () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");

    expect(() =>
      upsertMcpServerInConfigFile(cfgPath, {
        id: "bad-url",
        transport: "http",
        url: "file:///etc/passwd",
      })
    ).toThrow(/http:\/\/ or https:\/\//);

    upsertMcpServerInConfigFile(cfgPath, {
      id: "local-tool",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@example/mcp"],
      envPatch: { set: { API_TOKEN: "tok-abc" } },
    });

    const editorItems = readMcpServersForEditor(cfgPath);
    expect(editorItems[0].envKeys).toEqual(["API_TOKEN"]);
    expect(JSON.stringify(editorItems)).not.toContain("tok-abc");

    upsertMcpServerInConfigFile(cfgPath, {
      id: "local-tool",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@example/mcp@latest"],
      envPatch: { set: { API_TOKEN: "" } },
    });
    expect(readMcpServersRaw(cfgPath)["local-tool"].env).toEqual({ API_TOKEN: "tok-abc" });
  });
});
