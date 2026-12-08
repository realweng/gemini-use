import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getGitDiff } from "../../src/git/diff.js";
import { gitStageAndCommit, inspectGitRepo } from "../../src/git/ops.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-git-ops-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("git_inspect & git_stage_and_commit", () => {
  it("handles unborn HEAD gracefully and rejects flag injection in base", async () => {
    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "hello.ts"), "export const x = 1;\n", "utf8");

    const unbornOut = await inspectGitRepo({ workdir: dir });
    expect(unbornOut).toContain("unborn");
    expect(unbornOut).toContain("(no commits yet)");
    expect(unbornOut).toContain("hello.ts");

    await expect(
      inspectGitRepo({ workdir: dir, base: "--ext-diff" })
    ).rejects.toThrow(/must not start with "-"/);
  });

  it("stages, creates branch, commits in one call, and excludes lockfiles in git_inspect", async () => {
    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "package-lock.json"), '{"lock":1}\n', "utf8");

    const first = await gitStageAndCommit({
      workdir: dir,
      all: true,
      message: "initial commit",
    });
    expect(first.commit_sha).toMatch(/^[0-9a-f]+$/);

    // Modify both app.ts and package-lock.json
    fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(dir, "package-lock.json"), '{"lock":2}\n', "utf8");

    const inspected = await inspectGitRepo({ workdir: dir, excludeLockfiles: true });
    expect(inspected).toContain("export const v = 2;");
    expect(inspected).not.toContain('{"lock":2}');

    // Create branch + stage specific file + commit in one call
    const second = await gitStageAndCommit({
      workdir: dir,
      createBranch: "feat/batch-test",
      paths: ["app.ts"],
      message: "feat: bump v to 2",
    });
    expect(second.branch).toBe("feat/batch-test");
    expect(second.commit_sha).not.toBe(first.commit_sha);

    // Explicit path requesting package-lock.json must NOT be excluded
    const lockInspect = await inspectGitRepo({
      workdir: dir,
      base: first.commit_sha,
      paths: ["package-lock.json"],
    });
    expect(lockInspect).toContain('{"lock":2}');

    // Subdirectory workdir with relative paths & createBranch rollback on commit failure
    const subDir = path.join(dir, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "page.tsx"), "export default 1;\n", "utf8");
    execFileSync("git", ["add", "packages/web/page.tsx"], { cwd: dir });
    const subInspect = await inspectGitRepo({
      workdir: subDir,
      paths: ["page.tsx"],
    });
    expect(subInspect).toContain("packages/web/page.tsx");

    // Bad pathspec rolls back newly created branch cleanly
    await expect(
      gitStageAndCommit({
        workdir: dir,
        createBranch: "feat/should-rollback",
        paths: ["nonexistent-file.ts"],
        message: "should fail and rollback",
      })
    ).rejects.toThrow();
    const activeBranch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    expect(activeBranch).toBe("feat/batch-test");

    // git_inspect(commit) supports single commit, blocks range injection & mutual exclusivity
    const showOut = await inspectGitRepo({ workdir: dir, commit: second.commit_sha });
    expect(showOut).toContain("feat: bump v to 2");
    expect(showOut).toContain("export const v = 2;");

    await expect(
      inspectGitRepo({ workdir: dir, commit: `${first.commit_sha}..${second.commit_sha}` })
    ).rejects.toThrow(/range syntax/i);
    await expect(
      inspectGitRepo({ workdir: dir, commit: second.commit_sha, staged: true })
    ).rejects.toThrow(/cannot be combined/i);

    // getGitDiff renders base diff and rejects flag injection in base
    const diffOut = await getGitDiff({ workdir: dir, base: first.commit_sha });
    expect(diffOut).toContain("export const v = 2;");
    await expect(
      getGitDiff({ workdir: dir, base: "--output=/tmp/pwned" })
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
