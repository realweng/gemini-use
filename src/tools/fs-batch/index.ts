import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AppError } from "../../errors.js";
import { createGitCheckpoint, resolveGitTopLevel } from "../../git/checkpoint.js";
import { BoundedOutputBuffer } from "../../runtime/log-stream.js";
import { checkCommandSafety } from "../../security/command-guard.js";
import { type FsToolsContext, handleFsRead } from "../fs.js";
import {
  decodeStrictUtf8,
  extractFileOutline,
  isBinaryBuffer,
  sha256Hex,
} from "./content-ops.js";
import {
  atomicWriteWithRetry,
  executeTwoHopRename,
  mkdirTrackingCreated,
  nearestExistingAncestor,
  renameWithRetry,
} from "./path-ops.js";
import { BatchRollbackManager } from "./rollback.js";
import {
  type FsBatchContext,
  type FsBatchEditInput,
  type FsReadManyInput,
  TWO_MB,
} from "./types.js";
import { validateBatchEdits } from "./validator.js";

export { extractFileOutline } from "./content-ops.js";
export type {
  FsBatchContext,
  FsBatchEditInput,
  FsBatchEditItem,
  FsBatchEditMode,
  FsReadManyInput,
  FsReadManyItem,
} from "./types.js";

export async function handleFsReadMany(
  ctx: FsToolsContext,
  input: FsReadManyInput
): Promise<string> {
  if (!input.items || input.items.length === 0) {
    throw new AppError("INVALID_INPUT", "fs_read_many requires at least 1 item.");
  }
  if (input.items.length > 20) {
    throw new AppError("INVALID_INPUT", "fs_read_many supports at most 20 items per call.");
  }

  const continueOnError = input.continue_on_error ?? true;
  const defaultMode = input.mode ?? "full";
  const totalBudget = ctx.maxOutputChars;
  const reservedMeta = Math.min(Math.floor(totalBudget * 0.25), input.items.length * 120);
  let remainingBodyChars = Math.max(400, totalBudget - reservedMeta);

  const sections: string[] = [];
  let okCount = 0;
  let errorCount = 0;

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    const itemMode = item.mode ?? defaultMode;
    const remainingItems = input.items.length - i;
    const itemBudget = Math.max(120, Math.floor(remainingBodyChars / remainingItems));

    try {
      let normalized: string;
      if (itemMode === "outline") {
        const resolved = await ctx.pathGuard.resolve(item.path);
        const stat = await fsp.stat(resolved);
        if (stat.isDirectory()) {
          normalized = await handleFsRead(
            { pathGuard: ctx.pathGuard, maxOutputChars: itemBudget, headRatio: ctx.headRatio },
            item
          );
        } else if (stat.size > TWO_MB) {
          normalized = await handleFsRead(
            { pathGuard: ctx.pathGuard, maxOutputChars: itemBudget, headRatio: ctx.headRatio },
            { ...item, max_lines: 60 }
          );
        } else {
          const buf = await fsp.readFile(resolved);
          if (isBinaryBuffer(buf)) {
            throw new AppError("BINARY_FILE", `Refusing to read binary file: ${resolved}`);
          }
          const outline = extractFileOutline(resolved, decodeStrictUtf8(buf, resolved));
          const bufOut = new BoundedOutputBuffer(itemBudget, ctx.headRatio);
          bufOut.append(outline);
          normalized = bufOut.render();
        }
      } else {
        const rendered = await handleFsRead(
          {
            pathGuard: ctx.pathGuard,
            maxOutputChars: itemBudget,
            headRatio: ctx.headRatio,
          },
          item
        );
        normalized = rendered.replace("sha256: null", "sha256: unavailable (>2MB)");
      }

      sections.push(`=== [${i + 1}/${input.items.length}] ${item.path} ===\n${normalized}`);
      remainingBodyChars = Math.max(120, remainingBodyChars - normalized.length);
      okCount++;
    } catch (err) {
      const code = err instanceof AppError ? err.code : "INTERNAL_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      if (!continueOnError) {
        throw new AppError(
          code,
          `fs_read_many failed at item #${i + 1} (${item.path}): ${message}`
        );
      }
      sections.push(
        `=== [${i + 1}/${input.items.length}] ${item.path} ===\n[ERROR: ${code}] ${message}`
      );
      errorCount++;
    }
  }

  const header = `fs_read_many (${defaultMode}): ${okCount} succeeded, ${errorCount} failed (total ${input.items.length})`;
  const outBuf = new BoundedOutputBuffer(ctx.maxOutputChars, ctx.headRatio);
  outBuf.append(`${header}\n\n${sections.join("\n\n")}`);
  return outBuf.render();
}

export async function handleFsBatchEdit(
  ctx: FsBatchContext,
  input: FsBatchEditInput
): Promise<string> {
  if (!input.edits || input.edits.length === 0) {
    throw new AppError("INVALID_INPUT", "fs_batch_edit requires at least 1 edit.");
  }
  if (input.edits.length > 30) {
    throw new AppError("INVALID_INPUT", "fs_batch_edit supports at most 30 edits per call.");
  }

  if (input.verify_cmds && input.verify_cmds.length > 0) {
    if (input.verify_cmds.length > 5) {
      throw new AppError("INVALID_INPUT", "verify_cmds supports at most 5 commands.");
    }
    for (const cmd of input.verify_cmds) {
      checkCommandSafety(cmd);
    }
  }

  const dryRun = input.dry_run ?? false;
  const autoCheckpoint = input.auto_checkpoint ?? true;
  const explicitCheckpointRoot = input.checkpoint_workdir
    ? await resolveGitTopLevel(await ctx.pathGuard.resolve(input.checkpoint_workdir))
    : null;

  // === Phase 1: Pre-flight validation & ordered virtual planning ===
  const plan = await validateBatchEdits(ctx, input, explicitCheckpointRoot);
  const dirtyFiles = plan.fileOrder.map((k) => plan.files.get(k)!).filter((f) => f.dirty);

  if (dryRun) {
    const outBuf = new BoundedOutputBuffer(ctx.maxOutputChars, ctx.headRatio);
    outBuf.append(
      `Dry-run fs_batch_edit (${dirtyFiles.length} file(s), ${input.edits.length} edit(s)):\n\n${plan.dryRunLines.join("\n\n")}`
    );
    return outBuf.render();
  }

  // === Phase 2: Auto-checkpoint + ordered atomic commit with same-volume LIFO rollback ===
  const checkpoints: Record<string, string> = {};
  const skippedCheckpoints: string[] = [];

  if (explicitCheckpointRoot) {
    const cp = await createGitCheckpoint(explicitCheckpointRoot, "fs_batch_edit", ctx.stateDir);
    checkpoints[explicitCheckpointRoot] = cp.checkpoint_id;
  } else if (autoCheckpoint) {
    const discoveredRoots = new Set<string>();
    for (const p of plan.touchedPaths) {
      const ancestor = await nearestExistingAncestor(path.dirname(p));
      try {
        const root = await resolveGitTopLevel(ancestor);
        discoveredRoots.add(root);
      } catch (err) {
        if (err instanceof AppError && err.code === "NOT_GIT_REPO") {
          skippedCheckpoints.push(`${p} (not in a Git repo)`);
        } else {
          throw err;
        }
      }
    }
    for (const root of discoveredRoots) {
      try {
        const cp = await createGitCheckpoint(root, "fs_batch_edit", ctx.stateDir);
        checkpoints[root] = cp.checkpoint_id;
      } catch (err) {
        if (err instanceof AppError && (err.code === "UNBORN_HEAD" || err.code === "NOT_GIT_REPO")) {
          skippedCheckpoints.push(`${root} (${err.code})`);
        } else {
          throw err;
        }
      }
    }
  }

  // Co-locate hidden staging directory on the same filesystem as the first touched path
  const anchorDir =
    explicitCheckpointRoot ??
    (plan.touchedPaths.length > 0
      ? await nearestExistingAncestor(path.dirname(plan.touchedPaths[0]!))
      : ctx.pathGuard.getPrimaryRoot());
  const rollbackMgr = new BatchRollbackManager(anchorDir);
  const mutatedKeys = new Set<string>();

  try {
    try {
      for (const op of plan.ops) {
        if (op.kind === "delete") {
          await rollbackMgr.snapshotFileBeforeMutation(op.path);
          await fsp.unlink(op.path);
          mutatedKeys.add(op.canonicalKey);
          continue;
        }

        if (op.kind === "rename") {
          const createdDirs = await mkdirTrackingCreated(path.dirname(op.toPath));
          if (op.caseOnly) {
            await executeTwoHopRename(op.fromPath, op.toPath);
            rollbackMgr.recordRename(op.fromPath, op.toPath, true, createdDirs);
          } else {
            let dstExists = false;
            try {
              await fsp.lstat(op.toPath);
              dstExists = true;
            } catch {
              dstExists = false;
            }
            if (dstExists) {
              if (!op.overwrite) {
                throw new AppError(
                  "ALREADY_EXISTS",
                  `TOCTOU: rename destination already exists: ${op.toPath}`
                );
              }
              await rollbackMgr.snapshotFileBeforeMutation(op.toPath);
            }
            await renameWithRetry(op.fromPath, op.toPath);
            rollbackMgr.recordRename(op.fromPath, op.toPath, false, createdDirs);
          }
          mutatedKeys.add(op.fromKey);
          mutatedKeys.add(op.toKey);
          continue;
        }

        // op.kind === "write"
        let curStat: fs.Stats | null = null;
        try {
          curStat = await fsp.lstat(op.path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }

        if (curStat?.isSymbolicLink()) {
          throw new AppError("SYMLINK_NOT_ALLOWED", `TOCTOU: ${op.path} became a symlink.`);
        }

        if (curStat) {
          if (
            op.isFirstWriteToDiskPath &&
            !mutatedKeys.has(op.canonicalKey) &&
            op.expectedMtimeMs !== null &&
            op.expectedSize !== null &&
            (curStat.mtimeMs !== op.expectedMtimeMs || curStat.size !== op.expectedSize)
          ) {
            throw new AppError(
              "CONCURRENT_MODIFICATION",
              `File modified externally during batch edit: ${op.path}`
            );
          }
          await rollbackMgr.snapshotFileBeforeMutation(op.path);
          await atomicWriteWithRetry(op.path, op.content, op.mode);
          mutatedKeys.add(op.canonicalKey);
        } else {
          const createdDirs = await mkdirTrackingCreated(path.dirname(op.path));
          const fh = await fsp.open(op.path, "wx", 0o644);
          try {
            await fh.writeFile(op.content, "utf8");
          } finally {
            await fh.close();
          }
          rollbackMgr.recordCreated(op.path, createdDirs);
          mutatedKeys.add(op.canonicalKey);
        }
      }
    } catch (err) {
      const rollbackErrors = await rollbackMgr.rollbackAll();
      const baseMsg = err instanceof Error ? err.message : String(err);
      const rbSummary =
        rollbackErrors.length === 0
          ? `Rolled back ${rollbackMgr.getAppliedCount()} operation(s) cleanly.`
          : `Rollback had ${rollbackErrors.length} error(s): ${rollbackErrors.join("; ")}`;
      const cpNote =
        Object.keys(checkpoints).length > 0
          ? ` Checkpoints available: ${JSON.stringify(checkpoints)}`
          : "";
      throw new AppError("BATCH_COMMIT_FAILED", `${baseMsg}. ${rbSummary}${cpNote}`);
    }

    // === Optional Post-Commit Inline Verification ===
    let verification:
      | {
          ok: boolean;
          rolled_back: boolean;
          rollback_errors?: string[];
          output: string;
        }
      | undefined;

    if (input.verify_cmds && input.verify_cmds.length > 0) {
      if (!ctx.shellRunner) {
        throw new AppError("INTERNAL_ERROR", "verify_cmds requires ShellRunner in context.");
      }
      const verifyRes = await ctx.shellRunner.execBatchStructured({
        commands: input.verify_cmds,
        cwd: input.verify_cwd ?? (explicitCheckpointRoot ?? undefined),
        session_id: input.verify_session_id,
        stop_on_error: true,
      });

      let rolledBack = false;
      let rbErrors: string[] = [];
      if (!verifyRes.allOk && input.rollback_on_verify_fail) {
        rbErrors = await rollbackMgr.rollbackAll();
        rolledBack = rbErrors.length === 0;
      }

      verification = {
        ok: verifyRes.allOk,
        rolled_back: rolledBack,
        ...(rbErrors.length > 0 ? { rollback_errors: rbErrors } : {}),
        output: verifyRes.rendered,
      };
    }

    const fileSummaries = dirtyFiles.map((f) => ({
      path: f.resolvedPath,
      action: !f.existsNow ? "deleted" : f.existedOnDisk ? "updated" : "created",
      edits: f.editCount,
      ...(f.existsNow && !f.isSymlink
        ? {
            lines: f.currentContent.split(/\r?\n/).length,
            sha256: sha256Hex(f.currentContent),
          }
        : {}),
    }));

    return JSON.stringify(
      {
        ok: verification ? verification.ok : true,
        files_modified: fileSummaries.length,
        total_edits: input.edits.length,
        checkpoints,
        ...(skippedCheckpoints.length > 0 ? { skipped_checkpoints: skippedCheckpoints } : {}),
        files: fileSummaries,
        ...(verification ? { verification } : {}),
      },
      null,
      2
    );
  } finally {
    await rollbackMgr.cleanup();
  }
}
