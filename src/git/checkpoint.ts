import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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

function resolveShadowStoreDir(repoRoot: string, stateDir?: string): string {
  const baseState =
    stateDir ?? process.env.GEMINI_USE_STATE_DIR?.trim() ?? path.join(os.homedir(), ".gemini-use", "state");
  const repoHash = crypto.createHash("sha256").update(path.resolve(repoRoot)).digest("hex").slice(0, 16);
  return path.join(baseState, "checkpoints", repoHash);
}

async function resolveRepoGitObjectsDir(repoRoot: string): Promise<string> {
  const { stdout } = await runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
  const commonDir = stdout.trim();
  const absCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(repoRoot, commonDir);
  return path.join(absCommon, "objects");
}

async function ensureShadowGitRepo(repoRoot: string, stateDir?: string): Promise<string> {
  const shadowDir = resolveShadowStoreDir(repoRoot, stateDir);
  const headFile = path.join(shadowDir, "HEAD");
  if (!fs.existsSync(headFile)) {
    await fsp.mkdir(shadowDir, { recursive: true });
    await runGit(shadowDir, ["init", "--bare"]);
  }

  const repoObjectsDir = await resolveRepoGitObjectsDir(repoRoot);
  const alternatesFile = path.join(shadowDir, "objects", "info", "alternates");
  await fsp.mkdir(path.dirname(alternatesFile), { recursive: true });
  const existing = fs.existsSync(alternatesFile)
    ? await fsp.readFile(alternatesFile, "utf8")
    : "";
  if (!existing.split(/\r?\n/).includes(repoObjectsDir)) {
    const next = existing ? `${existing.trimEnd()}\n${repoObjectsDir}\n` : `${repoObjectsDir}\n`;
    await fsp.writeFile(alternatesFile, next, "utf8");
  }
  return shadowDir;
}

export interface CheckpointResult {
  checkpoint_id: string;
  ref: string;
  repo_root: string;
  head_commit: string;
  snapshot_commit: string;
  store: "out-of-band" | "in-repo";
}

export async function createGitCheckpoint(
  workdir: string,
  label = "auto",
  stateDir?: string
): Promise<CheckpointResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const headCommit = await verifyHasHead(repoRoot);
  const shadowDir = await ensureShadowGitRepo(repoRoot, stateDir);

  const id = `cp-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  const ref = `refs/gemini-use/checkpoints/${id}`;

  // Out-of-band shadow Git store + temp index keeps repoRoot/.git completely clean
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gemini-use-idx-"));
  const tmpIndex = path.join(tmpDir, "index");

  try {
    const shadowEnv = {
      GIT_DIR: shadowDir,
      GIT_WORK_TREE: repoRoot,
      GIT_INDEX_FILE: tmpIndex,
    };
    await runGit(repoRoot, ["read-tree", headCommit], shadowEnv);
    await runGit(repoRoot, ["add", "-A"], shadowEnv);
    const { stdout: treeOut } = await runGit(repoRoot, ["write-tree"], shadowEnv);
    const treeHash = treeOut.trim();

    const message = `gemini-use checkpoint: ${label}`;
    const { stdout: commitOut } = await runGit(
      repoRoot,
      ["commit-tree", treeHash, "-p", headCommit, "-m", message],
      shadowEnv
    );
    const snapshotCommit = commitOut.trim();

    await runGit(repoRoot, ["update-ref", ref, snapshotCommit], shadowEnv);

    return {
      checkpoint_id: id,
      ref,
      repo_root: repoRoot,
      head_commit: headCommit,
      snapshot_commit: snapshotCommit,
      store: "out-of-band",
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
  options: { cleanNewUntracked?: boolean; deleteRef?: boolean; stateDir?: string } = {}
): Promise<RollbackResult> {
  const repoRoot = await resolveGitTopLevel(workdir);
  const ref = `refs/gemini-use/checkpoints/${checkpointId}`;
  const shadowDir = resolveShadowStoreDir(repoRoot, options.stateDir);

  let useShadow = false;
  let parentHead = "";

  // 1. Check out-of-band shadow store first
  if (fs.existsSync(path.join(shadowDir, "HEAD"))) {
    try {
      const shadowEnv = { GIT_DIR: shadowDir, GIT_WORK_TREE: repoRoot };
      await runGit(repoRoot, ["rev-parse", "--verify", ref], shadowEnv);
      const { stdout } = await runGit(repoRoot, ["rev-parse", `${ref}^`], shadowEnv);
      parentHead = stdout.trim();
      useShadow = true;
    } catch {
      // Fallback to in-repo check below
    }
  }

  // 2. Backwards-compatible fallback to in-repo ref
  if (!useShadow) {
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
  }

  const cleanNewUntracked = options.cleanNewUntracked ?? true;
  const deleteRef = options.deleteRef ?? false;

  if (useShadow) {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gemini-use-rb-"));
    const tmpIndex = path.join(tmpDir, "index");
    try {
      const shadowEnv = {
        GIT_DIR: shadowDir,
        GIT_WORK_TREE: repoRoot,
        GIT_INDEX_FILE: tmpIndex,
      };
      // Restore tracked and checkpointed untracked files from out-of-band snapshot tree
      await runGit(repoRoot, ["read-tree", "--reset", "-u", ref], shadowEnv);

      if (cleanNewUntracked) {
        await runGit(repoRoot, ["clean", "-fd"], shadowEnv);
      }

      if (deleteRef) {
        await runGit(repoRoot, ["update-ref", "-d", ref], shadowEnv);
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    // Sync the main repository's HEAD & index to baseline parent commit while keeping restored worktree
    await runGit(repoRoot, ["reset", "--mixed", parentHead]);
  } else {
    await runGit(repoRoot, ["read-tree", "--reset", "-u", ref]);
    if (cleanNewUntracked) {
      await runGit(repoRoot, ["clean", "-fd"]);
    }
    await runGit(repoRoot, ["reset", "--mixed", parentHead]);
    if (deleteRef) {
      await runGit(repoRoot, ["update-ref", "-d", ref]);
    }
  }

  return {
    checkpoint_id: checkpointId,
    repo_root: repoRoot,
    restored_to_parent: parentHead,
    cleaned_new_untracked: cleanNewUntracked,
    deleted_ref: deleteRef,
  };
}
