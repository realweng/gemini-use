import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AppError } from "../errors.js";
import { buildSafeEnv } from "../security/command-guard.js";

const execFileAsync = promisify(execFile);

async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: buildSafeEnv(extraEnv),
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
    });
    return { stdout, stderr };
  } catch (err) {
    const execErr = err as { stderr?: string; message?: string };
    throw new Error(execErr.stderr?.trim() || execErr.message || String(err));
  }
}

export async function resolveGitTopLevel(workdir: string): Promise<string> {
  try {
    const { stdout } = await runGit(workdir, ["rev-parse", "--show-toplevel"]);
    const top = stdout.trim();
    if (!top) throw new Error("empty toplevel");
    return top;
  } catch {
    throw new AppError("NOT_GIT_REPO", `Directory is not inside a Git repository: ${workdir}`);
  }
}

export async function verifyHasHead(repoRoot: string): Promise<string> {
  try {
    const { stdout } = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    return stdout.trim();
  } catch {
    throw new AppError(
      "UNBORN_HEAD",
      `Git repository has no commits yet (unborn HEAD): ${repoRoot}. Make an initial commit before creating a checkpoint.`
    );
  }
}

export interface CheckpointResult {
  checkpoint_id: string;
  ref: string;
  repo_root: string;
  head_commit: string;
  snapshot_commit: string;
}

export async function createGitCheckpoint(
  workdir: string,
  label = "auto"
): Promise<CheckpointResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const headCommit = await verifyHasHead(repoRoot);

  const id = `cp-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  const ref = `refs/gemini-use/checkpoints/${id}`;

  // Create a temp directory and point GIT_INDEX_FILE to a non-existent file inside it
  // (Git fails with "index file smaller than expected" if a 0-byte file already exists)
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gemini-use-idx-"));
  const tmpIndex = path.join(tmpDir, "index");

  try {
    const idxEnv = { GIT_INDEX_FILE: tmpIndex };
    await runGit(repoRoot, ["read-tree", "HEAD"], idxEnv);
    await runGit(repoRoot, ["add", "-A"], idxEnv);
    const { stdout: treeOut } = await runGit(repoRoot, ["write-tree"], idxEnv);
    const treeHash = treeOut.trim();

    const message = `gemini-use checkpoint: ${label}`;
    const { stdout: commitOut } = await runGit(repoRoot, [
      "commit-tree",
      treeHash,
      "-p",
      headCommit,
      "-m",
      message,
    ]);
    const snapshotCommit = commitOut.trim();

    await runGit(repoRoot, ["update-ref", ref, snapshotCommit]);

    return {
      checkpoint_id: id,
      ref,
      repo_root: repoRoot,
      head_commit: headCommit,
      snapshot_commit: snapshotCommit,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface RollbackResult {
  checkpoint_id: string;
  repo_root: string;
  restored_to_parent: string;
  cleaned_new_untracked: boolean;
  deleted_ref: boolean;
}

export async function rollbackGitCheckpoint(
  workdir: string,
  checkpointId: string,
  options: { cleanNewUntracked?: boolean; deleteRef?: boolean } = {}
): Promise<RollbackResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const ref = `refs/gemini-use/checkpoints/${checkpointId}`;

  let parentHead: string;
  try {
    await runGit(repoRoot, ["rev-parse", "--verify", ref]);
    const { stdout } = await runGit(repoRoot, ["rev-parse", `${ref}^`]);
    parentHead = stdout.trim();
  } catch {
    throw new AppError(
      "CHECKPOINT_NOT_FOUND",
      `Checkpoint "${checkpointId}" not found in repository ${repoRoot}.`
    );
  }

  const cleanNewUntracked = options.cleanNewUntracked ?? true;
  const deleteRef = options.deleteRef ?? false;

  // Restore tracked and checkpointed untracked files from snapshot tree
  await runGit(repoRoot, ["read-tree", "--reset", "-u", ref]);

  // Remove untracked files created after checkpoint without -x (preserves .env and ignored files)
  if (cleanNewUntracked) {
    await runGit(repoRoot, ["clean", "-fd"]);
  }

  // Move HEAD & index back to baseline parent commit while keeping restored working tree
  await runGit(repoRoot, ["reset", "--mixed", parentHead]);

  if (deleteRef) {
    await runGit(repoRoot, ["update-ref", "-d", ref]);
  }

  return {
    checkpoint_id: checkpointId,
    repo_root: repoRoot,
    restored_to_parent: parentHead,
    cleaned_new_untracked: cleanNewUntracked,
    deleted_ref: deleteRef,
  };
}
