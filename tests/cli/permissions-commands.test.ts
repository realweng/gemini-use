import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handlePermissionsSubcommand } from "../../src/cli/permissions-commands.js";
import { readPersistedReadOnlyOverride } from "../../src/security/permission-engine.js";

const tmpDirs: string[] = [];
const prevEnv: Record<string, string | undefined> = {};

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-cli-perm-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("CLI permissions subcommand", () => {
  it("ignores non-permissions commands and toggles offline readOnlyMode override cleanly", async () => {
    expect(await handlePermissionsSubcommand(["remote", "status"])).toBe(false);

    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      [
        "runtime:",
        `  stateDir: ${JSON.stringify(stateDir)}`,
        "permissions:",
        "  toolExposure: grouped",
      ].join("\n")
    );

    prevEnv.GEMINI_USE_CONFIG = process.env.GEMINI_USE_CONFIG;
    prevEnv.GEMINI_USE_STATE_DIR = process.env.GEMINI_USE_STATE_DIR;
    process.env.GEMINI_USE_CONFIG = cfgPath;
    process.env.GEMINI_USE_STATE_DIR = stateDir;

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await handlePermissionsSubcommand(["permissions", "readonly", "on"])).toBe(true);
    expect(readPersistedReadOnlyOverride(stateDir)).toBe(true);

    expect(await handlePermissionsSubcommand(["permissions", "status"])).toBe(true);
    const statusOutput = logSpy.mock.calls.at(-1)?.[0] as string;
    expect(JSON.parse(statusOutput)).toMatchObject({
      online: false,
      toolExposure: "grouped",
      readOnlyMode: true,
      runtimeOverride: true,
    });

    expect(await handlePermissionsSubcommand(["permissions", "readonly", "off"])).toBe(true);
    expect(readPersistedReadOnlyOverride(stateDir)).toBe(false);
  });
});
