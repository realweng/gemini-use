import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getArgValue,
  handleCliSubcommand,
  parsePortArg,
} from "../../src/cli/remote-commands.js";
import { OAuthStore } from "../../src/transport/oauth-store.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-cli-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.GEMINI_USE_STATE_DIR;
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("remote-commands CLI helpers & offline oauth commands", () => {
  it("parses CLI flags and validates port arguments", () => {
    expect(getArgValue(["remote", "init", "--port", "4000"], "--port")).toBe("4000");
    expect(getArgValue(["remote", "init", "--port=8443"], "--port")).toBe("8443");
    expect(getArgValue(["remote", "init", "--port", "--no-service"], "--port")).toBeUndefined();

    expect(parsePortArg(undefined, 3847, "--port")).toBe(3847);
    expect(parsePortArg("8443", 3847, "--port")).toBe(8443);
    expect(() => parsePortArg("0", 3847, "--port")).toThrow(/Invalid --port/);
    expect(() => parsePortArg("70000", 3847, "--port")).toThrow(/Invalid --port/);
    expect(() => parsePortArg("abc", 3847, "--port")).toThrow(/Invalid --port/);
  });

  it("ignores non-subcommand argv and supports offline oauth status & revoke-all", async () => {
    expect(await handleCliSubcommand(["--daemon"])).toBe(false);

    const stateDir = makeTmpDir();
    process.env.GEMINI_USE_STATE_DIR = stateDir;

    // Pre-populate an OAuth client in sqlite
    const store = new OAuthStore(stateDir);
    store.upsertClient({
      clientId: "cli-test-client",
      clientSecretHash: null,
      clientName: "Test Client",
      redirectUris: ["https://gemini.google.com/callback"],
      tokenEndpointAuth: "none",
      createdAt: Date.now(),
      revokedAt: null,
    });
    store.close();

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });

    const statusHandled = await handleCliSubcommand(["oauth", "status"]);
    expect(statusHandled).toBe(true);
    const statusJson = JSON.parse(logs.join("\n"));
    expect(statusJson.daemon).toBe("offline");
    expect(statusJson.clients.some((c: { clientId: string }) => c.clientId === "cli-test-client")).toBe(true);

    logs.length = 0;
    const revokeHandled = await handleCliSubcommand(["oauth", "revoke-all", "--keep-clients"]);
    expect(revokeHandled).toBe(true);
    expect(logs.join("\n")).toContain("Daemon offline; revoked all sessions in oauth.db");
  });
});
