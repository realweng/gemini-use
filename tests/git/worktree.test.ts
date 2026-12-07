import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyGitWorktree,
  cleanupGitWorktree,
  createGitWorktree,
  listGitWorktrees,
} from "../../src/git/worktree.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeGitRepo(): string {
  const dir = makeTmpDir("gemini-use-wt-repo-");
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n", "utf8");
  execFileSync("git", ["add", "base.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("git worktree isolation", () => {
  it("runs two parallel isolated worktrees without conflict, applies one, and cleans up the other", async () => {
    const repo = makeGitRepo();
    const stateDir = makeTmpDir("gemini-use-wt-state-");

    const wt1 = await createGitWorktree(repo, "task-a", stateDir);
    const wt2 = await createGitWorktree(repo, "task-b", stateDir);

    const list = await listGitWorktrees(repo);
    expect(list.length).toBeGreaterThanOrEqual(3);

    // Parallel edits in separate worktrees leave main repo untouched
    fs.writeFileSync(path.join(wt1.worktree_path, "feature-a.txt"), "from-a\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktree_path, "feature-b.txt"), "from-b\n", "utf8");
    expect(fs.existsSync(path.join(repo, "feature-a.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "feature-b.txt"))).toBe(false);

    // Apply wt1 with cleanup=true (auto-commits dirty worktree, merges to main, removes wt1)
    const applied = await applyGitWorktree(repo, "task-a", { cleanup: true });
    expect(applied.committed_dirty_worktree).toBe(true);
    expect(applied.merged).toBe(true);
    expect(applied.cleaned_up).toBe(true);
    expect(fs.readFileSync(path.join(repo, "feature-a.txt"), "utf8")).toBe("from-a\n");

    // Discard wt2 without merging
    const cleaned = await cleanupGitWorktree(repo, "task-b", { deleteBranch: true, force: true });
    expect(cleaned.deleted_branch).toBe("gemini-use/wt/task-b");
    expect(fs.existsSync(path.join(repo, "feature-b.txt"))).toBe(false);
  });
});
