import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitCheckpoint, rollbackGitCheckpoint } from "../../src/git/checkpoint.js";

const tmpDirs: string[] = [];

function makeGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-git-test-"));
  tmpDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n", "utf8");
  fs.writeFileSync(path.join(dir, "tracked.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", ".gitignore", "tracked.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("git checkpoint & rollback", () => {
  it("captures tracked + untracked files without touching stash and preserves .env on rollback", async () => {
    const repo = makeGitRepo();
    const subDir = path.join(repo, "sub");
    fs.mkdirSync(subDir);
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=keep-me\n", "utf8");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "v2-before-agent\n", "utf8");
    fs.writeFileSync(path.join(repo, "untracked-keep.txt"), "keep-untracked\n", "utf8");

    // Invoke from subdirectory to verify toplevel normalization
    const cp = await createGitCheckpoint(subDir, "before-edit");
    expect(cp.checkpoint_id).toMatch(/^cp-/);
    expect(cp.store).toBe("out-of-band");

    // Verify neither user stash stack nor repo .git/refs/gemini-use was polluted
    const stashList = execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" }).trim();
    expect(stashList).toBe("");
    expect(fs.existsSync(path.join(repo, ".git", "refs", "gemini-use"))).toBe(false);

    // Simulate agent making destructive edits + adding a new junk untracked file
    fs.writeFileSync(path.join(repo, "tracked.txt"), "BROKEN\n", "utf8");
    fs.rmSync(path.join(repo, "untracked-keep.txt"));
    fs.writeFileSync(path.join(repo, "junk-after-cp.txt"), "delete-me\n", "utf8");

    await rollbackGitCheckpoint(subDir, cp.checkpoint_id, { cleanNewUntracked: true });

    expect(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8")).toBe("v2-before-agent\n");
    expect(fs.readFileSync(path.join(repo, "untracked-keep.txt"), "utf8")).toBe("keep-untracked\n");
    expect(fs.existsSync(path.join(repo, "junk-after-cp.txt"))).toBe(false);
    // Ignored .env must never be deleted
    expect(fs.readFileSync(path.join(repo, ".env"), "utf8")).toBe("SECRET=keep-me\n");
  });

  it("throws UNBORN_HEAD on empty repo without commits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-unborn-"));
    tmpDirs.push(dir);
    execFileSync("git", ["init"], { cwd: dir });

    await expect(createGitCheckpoint(dir)).rejects.toMatchObject({ code: "UNBORN_HEAD" });
  });
});
