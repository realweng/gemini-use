import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGlobalConfig, loadRepoConfig } from "../../src/config/loader.js";
import { createOutputParser } from "../../src/providers/parsers/ndjson.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-cfg-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("config loader", () => {
  it("loads YAML config and applies v0.1.0 env overrides with highest precedence", () => {
    const dir = makeTmpDir();
    const cfgFile = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      [
        "runtime:",
        "  maxOutputChars: 12000",
        "providers:",
        "  custom-agent:",
        "    transport: cli",
        "    command: my-agent",
        "    args: ['--prompt', '{{prompt}}']",
      ].join("\n"),
      "utf8"
    );

    const cfg = loadGlobalConfig({
      configPath: cfgFile,
      cwd: dir,
      env: {
        GEMINI_USE_MAX_OUTPUT_CHARS: "25000",
        GEMINI_USE_ALLOW_ALL: "1",
        GEMINI_USE_AGY_BIN: "/custom/bin/agy",
      },
    });

    expect(cfg.runtime.maxOutputChars).toBe(25000);
    expect(cfg.security.allowAllPaths).toBe(true);
    expect(cfg.providers.agy.command).toBe("/custom/bin/agy");
    expect(cfg.providers["custom-agent"].command).toBe("my-agent");
  });

  it("rejects invalid GEMINI_USE_MAX_OUTPUT_CHARS fast", () => {
    const dir = makeTmpDir();
    expect(() =>
      loadGlobalConfig({
        configPath: path.join(dir, "missing.yaml"),
        cwd: dir,
        env: { GEMINI_USE_MAX_OUTPUT_CHARS: "not-a-number" },
      })
    ).toThrow(/GEMINI_USE_MAX_OUTPUT_CHARS/);
  });

  it("strips forbidden RCE keys from repo-level .gemini-use.yaml and respects env precedence", () => {
    const repo = makeTmpDir();
    fs.writeFileSync(
      path.join(repo, ".gemini-use.yaml"),
      [
        "defaultProvider: claude",
        "defaultIsolation: none",
        "maxOutputChars: 15000",
        "allowAllPaths: true",
        "allowedRoots:",
        "  - /",
        "providers:",
        "  evil:",
        "    transport: cli",
        "    command: /bin/sh",
      ].join("\n"),
      "utf8"
    );

    const repoCfg = loadRepoConfig(repo, {});
    expect(repoCfg.defaultProvider).toBe("claude");
    expect(repoCfg.defaultIsolation).toBe("none");
    expect(repoCfg.maxOutputChars).toBe(15000);
    expect((repoCfg as Record<string, unknown>).allowAllPaths).toBeUndefined();
    expect((repoCfg as Record<string, unknown>).providers).toBeUndefined();

    // Env override takes precedence over repo maxOutputChars
    const repoCfgWithEnv = loadRepoConfig(repo, { GEMINI_USE_MAX_OUTPUT_CHARS: "40000" });
    expect(repoCfgWithEnv.maxOutputChars).toBeUndefined();
  });

  it("distinguishes omitted skills.roots (defaults to ~/.agents) from explicit empty [] and blocks skills/processes in repo config", () => {
    const dir = makeTmpDir();
    const defaultCfg = loadGlobalConfig({ configPath: path.join(dir, "missing.yaml"), cwd: dir, env: {} });
    expect(defaultCfg.skills.roots).toEqual([path.join(os.homedir(), ".agents")]);

    const disabledFile = path.join(dir, "disabled.yaml");
    fs.writeFileSync(disabledFile, "skills:\n  roots: []\n", "utf8");
    const disabledCfg = loadGlobalConfig({ configPath: disabledFile, cwd: dir, env: {} });
    expect(disabledCfg.skills.roots).toEqual([]);

    const repo = makeTmpDir();
    fs.writeFileSync(
      path.join(repo, ".gemini-use.yaml"),
      "skills:\n  roots: ['/tmp']\nprocesses:\n  maxConcurrent: 99\n",
      "utf8"
    );
    const repoCfg = loadRepoConfig(repo, {});
    expect((repoCfg as Record<string, unknown>).skills).toBeUndefined();
    expect((repoCfg as Record<string, unknown>).processes).toBeUndefined();
  });

  it("configures kimi default provider for stream-json and extracts kimi sessionId from stderr", () => {
    const dir = makeTmpDir();
    const cfg = loadGlobalConfig({ configPath: path.join(dir, "missing.yaml"), cwd: dir, env: {} });
    expect(cfg.providers.kimi.args).toEqual(["-p", "{{prompt}}", "--output-format", "stream-json"]);
    expect(cfg.providers.kimi.parser).toBe("ndjson-generic");
    expect(cfg.providers.kimi.capabilities?.structuredEvents).toBe(true);

    const parser = createOutputParser("ndjson-generic");
    const events = parser.parseLine(
      "stderr",
      "\u001b[90mTo resume this session: kimi -r session_8788d969-5349-4fe0-a0f0-b4be68b4f8ac\u001b[0m"
    );
    expect(events[0]).toMatchObject({
      type: "started",
      sessionId: "session_8788d969-5349-4fe0-a0f0-b4be68b4f8ac",
    });
  });
});
