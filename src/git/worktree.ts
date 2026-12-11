import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { AppError } from "../errors.js";
import { buildSafeEnv } from "../security/command-guard.js";
import { resolveGitTopLevel, verifyHasHead } from "./checkpoint.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: buildSafeEnv(),
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
    });
    return { stdout, stderr };
  } catch (err) {
    const execErr = err as { stderr?: string; message?: string };
    throw new Error(execErr.stderr?.trim() || execErr.message || String(err));
  }
}

export interface WorktreeCreateResult {
  task_id: string;
  repo_root: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
}

export async function createGitWorktree(
  workdir: string,
  taskId: string,
  stateDir: string
): Promise<WorktreeCreateResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const baseCommit = await verifyHasHead(repoRoot);

  const branch = `gemini-use/wt/${taskId}`;
  const worktreesRoot = path.join(stateDir, "worktrees");
  await fsp.mkdir(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, taskId);

  await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);

  return {
    task_id: taskId,
    repo_root: repoRoot,
    worktree_path: worktreePath,
    branch,
    base_commit: baseCommit,
  };
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  bare?: boolean;
}

export async function listGitWorktrees(workdir: string): Promise<WorktreeEntry[]> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const { stdout } = await runGit(repoRoot, [
    "-c",
    "core.fsmonitor=false",
    "worktree",
    "list",
    "--porcelain",
  ]);
  const blocks = stdout.trim().split(/\r?\n\r?\n/).filter(Boolean);

  return blocks.map((block) => {
    const entry: WorktreeEntry = { path: "" };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) entry.path = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) entry.head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch ")) entry.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      else if (line === "bare") entry.bare = true;
    }
    return entry;
  });
}

export interface WorktreeApplyResult {
  repo_root: string;
  branch: string;
  committed_dirty_worktree: boolean;
  merged: boolean;
  cleaned_up: boolean;
  merge_output: string;
}

export async function applyGitWorktree(
  workdir: string,
  branchOrTaskId: string,
  options: { cleanup?: boolean } = {}
): Promise<WorktreeApplyResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const branch = branchOrTaskId.startsWith("gemini-use/wt/")
    ? branchOrTaskId
    : `gemini-use/wt/${branchOrTaskId}`;

  const worktrees = await listGitWorktrees(repoRoot);
  const matched = worktrees.find((w) => w.branch === branch || w.branch === branchOrTaskId);
  const targetBranch = matched?.branch ?? branch;

  let committedDirty = false;
  if (matched?.path) {
    const { stdout: statusOut } = await runGit(matched.path, ["status", "--porcelain"]);
    if (statusOut.trim().length > 0) {
      await runGit(matched.path, ["add", "-A"]);
      await runGit(matched.path, ["commit", "-m", `gemini-use: worktree changes (${targetBranch})`]);
      committedDirty = true;
    }
  }

  let mergeOutput: string;
  try {
    const { stdout } = await runGit(repoRoot, ["merge", "--no-edit", targetBranch]);
    mergeOutput = stdout.trim() || "Merged cleanly.";
  } catch (err) {
    throw new AppError(
      "INTERNAL_ERROR",
      `Failed to merge branch "${targetBranch}" into ${repoRoot}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let cleanedUp = false;
  if (options.cleanup) {
    await cleanupGitWorktree(repoRoot, matched?.path ?? targetBranch, {
      deleteBranch: true,
      force: true,
    });
    cleanedUp = true;
  }

  return {
    repo_root: repoRoot,
    branch: targetBranch,
    committed_dirty_worktree: committedDirty,
    merged: true,
    cleaned_up: cleanedUp,
    merge_output: mergeOutput,
  };
}

export interface WorktreeCleanupResult {
  repo_root: string;
  removed_path: string | null;
  deleted_branch: string | null;
}

export async function cleanupGitWorktree(
  workdir: string,
  taskIdOrPathOrBranch: string,
  options: { deleteBranch?: boolean; force?: boolean } = {}
): Promise<WorktreeCleanupResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const worktrees = await listGitWorktrees(repoRoot);

  const candidateBranch = taskIdOrPathOrBranch.startsWith("gemini-use/wt/")
    ? taskIdOrPathOrBranch
    : `gemini-use/wt/${taskIdOrPathOrBranch}`;

  const matched = worktrees.find(
    (w) =>
      w.path === taskIdOrPathOrBranch ||
      w.branch === taskIdOrPathOrBranch ||
      w.branch === candidateBranch ||
      path.basename(w.path) === taskIdOrPathOrBranch
  );

  let removedPath: string | null = null;
  if (matched && matched.path !== repoRoot) {
    const rmArgs = ["worktree", "remove"];
    if (options.force ?? true) rmArgs.push("--force");
    rmArgs.push(matched.path);
    await runGit(repoRoot, rmArgs);
    removedPath = matched.path;
  }
  await runGit(repoRoot, ["worktree", "prune"]);

  let deletedBranch: string | null = null;
  if (options.deleteBranch ?? true) {
    const branchToDelete = matched?.branch ?? candidateBranch;
    try {
      await runGit(repoRoot, ["branch", "-D", branchToDelete]);
      deletedBranch = branchToDelete;
    } catch {
      // Branch may already be deleted
    }
  }

  return {
    repo_root: repoRoot,
    removed_path: removedPath,
    deleted_branch: deletedBranch,
  };
}
