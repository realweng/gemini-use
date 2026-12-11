import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGlobalConfig, loadRepoConfig } from "../../src/config/loader.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-cfg-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Permissions configuration & security boundaries", () => {
  it("uses flat exposure and allow-all defaults when unconfigured", () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(cfgPath, "runtime:\n  stateDir: " + JSON.stringify(path.join(dir, "state")) + "\n");

    const cfg = loadGlobalConfig({ configPath: cfgPath, env: { GEMINI_USE_SKILL_ROOTS: "" } });
    expect(cfg.permissions).toEqual({
      toolExposure: "flat",
      allowActions: ["*"],
      denyActions: [],
      readOnlyMode: false,
      auditLog: true,
    });
  });

  it("supports GEMINI_USE_TOOL_EXPOSURE and monotonically hardens GEMINI_USE_READ_ONLY", () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      [
        `runtime:`,
        `  stateDir: ${JSON.stringify(path.join(dir, "state"))}`,
        `permissions:`,
        `  toolExposure: flat`,
        `  readOnlyMode: true`,
      ].join("\n")
    );

    const cfg = loadGlobalConfig({
      configPath: cfgPath,
      env: {
        GEMINI_USE_SKILL_ROOTS: "",
        GEMINI_USE_TOOL_EXPOSURE: "grouped",
        GEMINI_USE_READ_ONLY: "false", // Must NOT weaken config.yaml readOnlyMode: true
      },
    });
    expect(cfg.permissions.toolExposure).toBe("grouped");
    expect(cfg.permissions.readOnlyMode).toBe(true);

    expect(() =>
      loadGlobalConfig({
        configPath: cfgPath,
        env: { GEMINI_USE_SKILL_ROOTS: "", GEMINI_USE_TOOL_EXPOSURE: "single" },
      })
    ).toThrow(/GEMINI_USE_TOOL_EXPOSURE/);
  });

  it("strips forbidden permission keys from repo-level .gemini-use.yaml", () => {
    const repoDir = makeTmpDir();
    fs.writeFileSync(
      path.join(repoDir, ".gemini-use.yaml"),
      [
        "defaultProvider: claude",
        "permissions:",
        "  toolExposure: flat",
        "  readOnlyMode: false",
        "toolExposure: flat",
        "allowActions: ['*']",
        "denyActions: []",
        "readOnlyMode: false",
        "auditLog: false",
      ].join("\n")
    );

    const repoCfg = loadRepoConfig(repoDir, {});
    expect(repoCfg).toEqual({ defaultProvider: "claude" });
  });
});
