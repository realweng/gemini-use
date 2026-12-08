import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../../src/runtime/task-store.js";
import { buildFallbackPath, checkCommandSafety } from "../../src/security/command-guard.js";
import { PathGuard } from "../../src/security/path-guard.js";
import { buildShellInvocation, ShellRunner } from "../../src/tools/shell.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-shell-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ShellRunner & command-guard", () => {
  it("persists cwd per session_id even when command exits explicitly", async () => {
    const dir = makeTmpDir();
    const sub = path.join(dir, "nested");
    fs.mkdirSync(sub);

    const runner = new ShellRunner({
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    });

    const out1 = await runner.exec({
      session_id: "s1",
      command: "cd nested && echo hello && exit 0",
    });
    expect(out1).toContain("exit_code: 0");
    expect(out1).toContain("hello");
    expect(out1).toContain(path.basename(sub));

    const out2 = await runner.exec({ session_id: "s1", command: "pwd" });
    expect(out2).toContain(path.basename(sub));
  });

  it("blocks destructive Unix & Windows commands and preserves cross-platform PATH ordering", async () => {
    const dir = makeTmpDir();
    const runner = new ShellRunner({
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    });

    await expect(runner.exec({ command: "rm -fr /" })).rejects.toMatchObject({
      code: "COMMAND_BLOCKED",
    });
    expect(() => checkCommandSafety("rd /s /q C:\\")).toThrow(/COMMAND_BLOCKED|safety guardrail/);
    expect(() => checkCommandSafety("Remove-Item -Recurse -Force C:\\")).toThrow(/safety guardrail/);

    const posixPath = buildFallbackPath("/custom/nvm/bin:/usr/bin", "darwin");
    expect(posixPath.startsWith("/custom/nvm/bin:/usr/bin")).toBe(true);
    expect(posixPath).toContain("/opt/homebrew/bin");

    const winPath = buildFallbackPath("C:\\nvm\\v24;C:\\Windows\\System32", "win32");
    expect(winPath.startsWith("C:\\nvm\\v24;C:\\Windows\\System32")).toBe(true);
    expect(winPath).not.toContain("/opt/homebrew/bin");
  });

  it("builds PowerShell cwd-tracking invocation for win32", () => {
    const inv = buildShellInvocation("Get-ChildItem", "win32");
    expect(inv.bin.toLowerCase()).toMatch(/(pwsh|powershell)\.exe$/);
    expect(inv.args).toContain("-NoProfile");
    expect(inv.args[inv.args.length - 1]).toContain("Get-Location");
    expect(inv.args[inv.args.length - 1]).toContain("__MCP_CWD_FILE");
  });

  it("persists session cwd across separate ShellRunner instances via TaskStore", async () => {
    const dir = makeTmpDir();
    const stateDir = makeTmpDir();
    const sub = path.join(dir, "persisted-sub");
    fs.mkdirSync(sub);

    const store1 = new TaskStore(stateDir);
    const runner1 = new ShellRunner({
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
      sessionStore: store1,
    });
    await runner1.exec({ session_id: "cross-proc", command: "cd persisted-sub" });
    store1.close();

    // Simulate MCP stdio process restart with a fresh TaskStore + ShellRunner
    const store2 = new TaskStore(stateDir);
    const runner2 = new ShellRunner({
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
      sessionStore: store2,
    });
    const out = await runner2.exec({ session_id: "cross-proc", command: "pwd" });
    store2.close();

    expect(out).toContain("persisted-sub");
  });

  it("execBatch runs ordered commands sharing cwd and stops early on error", async () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, "sub"));
    const runner = new ShellRunner({
      pathGuard: new PathGuard([dir], false),
      maxOutputChars: 30_000,
      headRatio: 0.2,
    });

    const out = await runner.execBatch({
      session_id: "batch-s1",
      commands: ["cd sub", "pwd", "exit 7", "echo should-not-run"],
      stop_on_error: true,
    });
    expect(out).toContain("2 succeeded, 1 failed (ran 3/4, stopped early)");
    expect(out).toContain("sub");
    expect(out).not.toContain("should-not-run");

    // Keeps input.cwd for subsequent commands if command #1 fails with stop_on_error: false
    const out2 = await runner.execBatch({
      session_id: "batch-s2",
      cwd: path.join(dir, "sub"),
      commands: ["exit 2", "pwd"],
      stop_on_error: false,
    });
    expect(out2).toContain("1 succeeded, 1 failed (ran 2/2)");
    expect(out2).toContain("sub");

    // Pre-checks all commands before running any
    await expect(
      runner.execBatch({
        commands: ["echo ok", "rm -rf /"],
      })
    ).rejects.toMatchObject({ code: "COMMAND_BLOCKED" });
  });
});
