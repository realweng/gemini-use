import { createGitCheckpoint, rollbackGitCheckpoint } from "../git/checkpoint.js";
import { getGitDiff } from "../git/diff.js";
import {
  applyGitWorktree,
  cleanupGitWorktree,
  listGitWorktrees,
} from "../git/worktree.js";
import type { PathGuard } from "../security/path-guard.js";

export interface GitToolsContext {
  pathGuard: PathGuard;
  maxOutputChars: number;
  headRatio: number;
}

export async function handleGitDiff(
  ctx: GitToolsContext,
  input: { workdir: string; base?: string; staged?: boolean }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  return getGitDiff({
    workdir,
    base: input.base,
    staged: input.staged,
    maxOutputChars: ctx.maxOutputChars,
    headRatio: ctx.headRatio,
  });
}

export async function handleGitCheckpoint(
  ctx: GitToolsContext,
  input: { workdir: string; label?: string }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const result = await createGitCheckpoint(workdir, input.label ?? "manual");
  return JSON.stringify(result, null, 2);
}

export async function handleGitRollback(
  ctx: GitToolsContext,
  input: {
    workdir: string;
    checkpoint_id: string;
    clean_new_untracked?: boolean;
    delete_ref?: boolean;
  }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const result = await rollbackGitCheckpoint(workdir, input.checkpoint_id, {
    cleanNewUntracked: input.clean_new_untracked,
    deleteRef: input.delete_ref,
  });
  return JSON.stringify(result, null, 2);
}

export async function handleGitWorktreeList(
  ctx: GitToolsContext,
  input: { workdir: string }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const entries = await listGitWorktrees(workdir);
  return JSON.stringify({ worktrees: entries }, null, 2);
}

export async function handleGitWorktreeApply(
  ctx: GitToolsContext,
  input: { workdir: string; target: string; cleanup?: boolean }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const result = await applyGitWorktree(workdir, input.target, {
    cleanup: input.cleanup,
  });
  return JSON.stringify(result, null, 2);
}

export async function handleGitWorktreeCleanup(
  ctx: GitToolsContext,
  input: { workdir: string; target: string; delete_branch?: boolean; force?: boolean }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const result = await cleanupGitWorktree(workdir, input.target, {
    deleteBranch: input.delete_branch,
    force: input.force,
  });
  return JSON.stringify(result, null, 2);
}
