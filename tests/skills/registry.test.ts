import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathGuard } from "../../src/security/path-guard.js";
import { SkillRegistry } from "../../src/skills/registry.js";
import { handleFsEdit } from "../../src/tools/fs.js";
import {
  handleSkillInspect,
  handleSkillRun,
  parseShebangCommand,
  sanitizeSkillEnv,
} from "../../src/tools/skill.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-skills-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SkillRegistry & skill_inspect / skill_run", () => {
  it("discovers skills, skips .disabled-*, supports @scope and @agents, paginates >8KB TOC, and enforces read-only isolation", async () => {
    const root = makeTmpDir();
    const workspace = makeTmpDir();
    const skillsDir = path.join(root, "skills");
    const agentsDir = path.join(root, "agents");
    fs.mkdirSync(path.join(skillsDir, ".disabled-hidden"), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, ".disabled-hidden", "SKILL.md"), "---\nname: hidden\n---\n", "utf8");
    fs.writeFileSync(path.join(skillsDir, "STRAY.md"), "# stray top-level file\n", "utf8");

    // Normal skill with >8KB SKILL.md
    const bigSkillDir = path.join(skillsDir, "big-skill");
    fs.mkdirSync(path.join(bigSkillDir, "scripts"), { recursive: true });
    const bigBody = [
      "---",
      "name: big-skill",
      "description: A large skill for TOC pagination",
      "---",
      "# Overview",
      "A".repeat(4500),
      "## Details",
      "B".repeat(4500),
    ].join("\n");
    fs.writeFileSync(path.join(bigSkillDir, "SKILL.md"), bigBody, "utf8");

    // Scoped skill
    const scopedDir = path.join(skillsDir, "@team", "helper");
    fs.mkdirSync(scopedDir, { recursive: true });
    fs.writeFileSync(
      path.join(scopedDir, "SKILL.md"),
      "---\nname: helper\ndescription: Scoped helper\n---\nHello scoped!\n",
      "utf8"
    );

    // @agents persona
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, "reviewer.md"),
      "---\nname: reviewer\ndescription: Code reviewer persona\n---\nReview carefully.\n",
      "utf8"
    );

    const skillRegistry = new SkillRegistry({ roots: [root] });
    const pathGuard = new PathGuard([workspace]);
    const ctx = { skillRegistry, pathGuard, headRatio: 0.2 };

    const listed = await handleSkillInspect(ctx, { action: "list" });
    expect(listed).toContain("big-skill");
    expect(listed).toContain("@team/helper");
    expect(listed).toContain("@agents/reviewer");
    expect(listed).not.toContain("disabled-hidden");
    expect(listed).not.toContain("STRAY");

    // >8KB SKILL.md returns TOC by default
    const tocOut = await handleSkillInspect(ctx, { action: "read", skill: "big-skill" });
    expect(tocOut).toContain("Mode: TOC");
    expect(tocOut).toContain("Details");

    // Section read returns body without 20/80 slicing
    const secOut = await handleSkillInspect(ctx, {
      action: "read",
      skill: "big-skill",
      section: "Details",
    });
    expect(secOut).toContain("## Details");
    expect(secOut).toContain("BBBB");

    // Workspace fs_edit cannot write inside ~/.agents root
    await expect(
      handleFsEdit(
        { pathGuard, maxOutputChars: 30_000, headRatio: 0.2 },
        { path: path.join(bigSkillDir, "SKILL.md"), mode: "overwrite", new_text: "pwned" }
      )
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
  });

  it("blocks path escapes, strips loader env families, and executes scripts shell-free", async () => {
    const cleanEnv = sanitizeSkillEnv({
      PATH: "/usr/bin",
      NODE_OPTIONS: "--require=evil.js",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      LD_PRELOAD: "/tmp/evil.so",
      PYTHONPATH: "/tmp/evil",
      BASH_ENV: "/tmp/evil.sh",
      SAFE_VAR: "ok",
    });
    expect(cleanEnv.SAFE_VAR).toBe("ok");
    expect(cleanEnv.NODE_OPTIONS).toBeUndefined();
    expect(cleanEnv.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(cleanEnv.LD_PRELOAD).toBeUndefined();
    expect(cleanEnv.PYTHONPATH).toBeUndefined();
    expect(cleanEnv.BASH_ENV).toBeUndefined();

    const root = makeTmpDir();
    const workspace = makeTmpDir();
    const skillDir = path.join(root, "skills", "runner-demo");
    const scriptsDir = path.join(skillDir, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: runner-demo\n---\n", "utf8");

    const outsideSecret = path.join(root, "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
    fs.symlinkSync(outsideSecret, path.join(skillDir, "escape.txt"));

    const skillRegistry = new SkillRegistry({ roots: [root] });
    const pathGuard = new PathGuard([workspace]);
    const ctx = { skillRegistry, pathGuard, headRatio: 0.2 };

    // Symlink escape on read is rejected
    await expect(
      handleSkillInspect(ctx, { action: "read", skill: "runner-demo", file: "escape.txt" })
    ).rejects.toMatchObject({ code: "SKILL_PATH_ESCAPE" });

    // Traversal on skill_run is rejected
    await expect(
      handleSkillRun(ctx, { skill: "runner-demo", script: "../SKILL.md" })
    ).rejects.toMatchObject({ code: "SKILL_PATH_ESCAPE" });

    if (process.platform !== "win32") {
      const scriptFile = path.join(scriptsDir, "echo.sh");
      fs.writeFileSync(scriptFile, "#!/bin/sh\necho \"ARG=$1\"\n", { mode: 0o755 });
      const runOut = await handleSkillRun(ctx, {
        skill: "runner-demo",
        script: "echo.sh",
        args: ["hello; touch SHOULD_NOT_RUN"],
        cwd: workspace,
      });
      expect(runOut).toContain("exit_code=0");
      expect(runOut).toContain("ARG=hello; touch SHOULD_NOT_RUN");
      expect(fs.existsSync(path.join(workspace, "SHOULD_NOT_RUN"))).toBe(false);

      // Non-zero exit with >6KB stdout & >4KB stderr must still return valid parseable JSON envelope
      const loudFail = path.join(scriptsDir, "loud-fail.sh");
      fs.writeFileSync(
        loudFail,
        `#!/bin/sh\nawk 'BEGIN { for (i=0; i<8000; i++) printf "O" }'\nawk 'BEGIN { for (i=0; i<6000; i++) printf "E" }' >&2\nexit 2\n`,
        { mode: 0o755 }
      );
      const failOut = await handleSkillRun(ctx, {
        skill: "runner-demo",
        script: "loud-fail.sh",
        cwd: workspace,
      });
      const parsedFail = JSON.parse(failOut) as {
        ok: boolean;
        exit_code: number;
        stdout_truncated: boolean;
        stderr_truncated: boolean;
        stdout: string;
        stderr: string;
      };
      expect(parsedFail.ok).toBe(false);
      expect(parsedFail.exit_code).toBe(2);
      expect(parsedFail.stdout_truncated).toBe(true);
      expect(parsedFail.stderr_truncated).toBe(true);
      expect(parsedFail.stdout.length).toBeLessThanOrEqual(6_200);
      expect(parsedFail.stderr.length).toBeLessThanOrEqual(4_200);

      // Non-executable script WITH valid shebang (0o644 + CRLF) executes via interpreter fallback
      const nonExecScript = path.join(scriptsDir, "no-exec.sh");
      fs.writeFileSync(nonExecScript, "#!/usr/bin/env sh\r\necho \"FALLBACK=$1\"\r\n", {
        mode: 0o644,
      });
      const fallbackOut = await handleSkillRun(ctx, {
        skill: "runner-demo",
        script: "no-exec.sh",
        args: ["works"],
        cwd: workspace,
      });
      expect(fallbackOut).toContain("exit_code=0");
      expect(fallbackOut).toContain("FALLBACK=works");

      // Non-executable Windows script without shebang on POSIX still fails with INTERNAL_ERROR
      const ps1File = path.join(scriptsDir, "win-only.ps1");
      fs.writeFileSync(ps1File, "Write-Output 'hi'\n", { mode: 0o644 });
      await expect(
        handleSkillRun(ctx, { skill: "runner-demo", script: "win-only.ps1", cwd: workspace })
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    }

    // Unknown skill throws SKILL_NOT_FOUND
    await expect(
      handleSkillInspect(ctx, { action: "read", skill: "nonexistent-skill" })
    ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });

    // CRLF normalization, offset/limit pagination, and cache invalidation on SKILL.md size change
    const crlfPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(
      crlfPath,
      "---\r\nname: runner-demo\r\ndescription: v2 updated\r\n---\r\nline1\r\nline2\r\nline3\r\n",
      "utf8"
    );
    await skillRegistry.refresh(true);
    const updatedList = await handleSkillInspect(ctx, { action: "list" });
    expect(updatedList).toContain("v2 updated");
    const pageOut = await handleSkillInspect(ctx, {
      action: "read",
      skill: "runner-demo",
      offset: 0,
      limit: 40,
    });
    expect(pageOut).not.toContain("\r");
  }, 15_000);

  it("parseShebangCommand validates allowlisted interpreters and blocks env/flag injection", () => {
    expect(parseShebangCommand("#!/bin/sh")).toEqual({ command: "/bin/sh", args: [] });
    expect(parseShebangCommand("#!/bin/sh -e")).toEqual({ command: "/bin/sh", args: ["-e"] });
    expect(parseShebangCommand("#! /usr/bin/env   python3  ")).toEqual({
      command: "/usr/bin/env",
      args: ["--", "python3"],
    });
    expect(parseShebangCommand("#!/usr/bin/env -S node --no-warnings")).toEqual({
      command: "/usr/bin/env",
      args: ["--", "node", "--no-warnings"],
    });
    expect(parseShebangCommand("#!/usr/bin/python3 -u")).toEqual({
      command: "/usr/bin/python3",
      args: ["-u"],
    });

    // Reject unsafe, untrusted-dir, or malformed shebangs
    expect(parseShebangCommand("")).toBeNull();
    expect(parseShebangCommand("#!")).toBeNull();
    expect(parseShebangCommand("#!python3")).toBeNull();
    expect(parseShebangCommand("#!/bin/sh\necho hi")).toBeNull();
    expect(parseShebangCommand("#!/bin/sh\0")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/env NODE_OPTIONS=--evil node")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/env -u PATH python3")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/env -S sh -x\\_-c\\_id")).toBeNull();
    expect(parseShebangCommand("#!/bin/sh -c")).toBeNull();
    expect(parseShebangCommand("#!/bin/sh -xc")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/python3 /tmp/evil.py")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/python3 -m")).toBeNull();
    expect(parseShebangCommand("#!/tmp/evil/python3")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/../../bin/sh")).toBeNull();
    expect(parseShebangCommand("#!/usr/bin/curl")).toBeNull();
  });
});
