import fs from "node:fs";
import fsp from "node:fs/promises";
import { AppError } from "../../errors.js";
import {
  applyParsedHunks,
  buildCompactDiff,
  decodeStrictUtf8,
  detectDominantEol,
  isBinaryBuffer,
  normalizeEol,
  sha256Hex,
} from "./content-ops.js";
import {
  computeCanonicalKey,
  isInsideGitInternalDir,
  isTrueCaseOnlyRename,
  isWithinDir,
  resolvePathNoFollowLeaf,
} from "./path-ops.js";
import {
  type FsBatchContext,
  type FsBatchEditInput,
  MAX_BATCH_MEMORY_BYTES,
  type PlannedOp,
  TWO_MB,
  type VirtualFileState,
} from "./types.js";

export interface ValidatedBatchPlan {
  files: Map<string, VirtualFileState>;
  fileOrder: string[];
  ops: PlannedOp[];
  touchedPaths: string[];
  dryRunLines: string[];
}

async function loadVirtualState(
  files: Map<string, VirtualFileState>,
  fileOrder: string[],
  resolvedPath: string,
  editLabel: string,
  allowSymlink: boolean,
  expectedHash: string | undefined,
  memTracker: { bytes: number },
  needContent: boolean
): Promise<VirtualFileState> {
  const canonicalKey = await computeCanonicalKey(resolvedPath);
  const existing = files.get(canonicalKey);
  if (existing) {
    if (!allowSymlink && existing.isSymlink) {
      throw new AppError(
        "SYMLINK_NOT_ALLOWED",
        `${editLabel} (${resolvedPath}): refusing to edit symlink target directly.`
      );
    }
    return existing;
  }

  let lstatInfo: fs.Stats | null = null;
  try {
    lstatInfo = await fsp.lstat(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const isSymlink = Boolean(lstatInfo?.isSymbolicLink());
  if (isSymlink && !allowSymlink) {
    throw new AppError(
      "SYMLINK_NOT_ALLOWED",
      `${editLabel} (${resolvedPath}): refusing to edit symlink target directly.`
    );
  }
  if (lstatInfo?.isDirectory()) {
    throw new AppError(
      "INVALID_INPUT",
      `${editLabel} (${resolvedPath}): target path is a directory (only single files are allowed).`
    );
  }

  let originalBuffer: Buffer | null = null;
  let originalText = "";
  let initialHash: string | null = null;
  let eol: "\r\n" | "\n" = "\n";
  let symlinkTarget: string | null = null;

  if (lstatInfo) {
    if (isSymlink) {
      symlinkTarget = await fsp.readlink(resolvedPath);
    } else if (needContent) {
      if (lstatInfo.size > TWO_MB) {
        if (expectedHash !== undefined) {
          throw new AppError(
            "INVALID_INPUT",
            `${editLabel} (${resolvedPath}): expected_hash is not supported for files >2MB.`
          );
        }
        if (memTracker.bytes + lstatInfo.size > MAX_BATCH_MEMORY_BYTES) {
          throw new AppError(
            "BATCH_TOO_LARGE",
            `${editLabel} (${resolvedPath}): batch memory limit (16MB) exceeded.`
          );
        }
      }
      originalBuffer = await fsp.readFile(resolvedPath);
      memTracker.bytes += originalBuffer.length;
      if (memTracker.bytes > MAX_BATCH_MEMORY_BYTES) {
        throw new AppError(
          "BATCH_TOO_LARGE",
          `${editLabel} (${resolvedPath}): batch memory limit (16MB) exceeded.`
        );
      }
      if (isBinaryBuffer(originalBuffer)) {
        throw new AppError(
          "BINARY_FILE",
          `${editLabel} (${resolvedPath}): refusing to edit binary file.`
        );
      }
      originalText = decodeStrictUtf8(originalBuffer, resolvedPath);
      initialHash = sha256Hex(originalText);
      eol = detectDominantEol(originalText);
    }
  }

  const state: VirtualFileState = {
    canonicalKey,
    resolvedPath,
    existedOnDisk: Boolean(lstatInfo),
    existsNow: Boolean(lstatInfo),
    isSymlink,
    symlinkTarget,
    originalBuffer,
    originalMode: lstatInfo ? lstatInfo.mode : null,
    originalMtimeMs: lstatInfo ? lstatInfo.mtimeMs : null,
    originalSize: lstatInfo ? lstatInfo.size : null,
    initialHash,
    eol,
    currentContent: originalText,
    dirty: false,
    editCount: 0,
  };
  files.set(canonicalKey, state);
  fileOrder.push(canonicalKey);
  return state;
}

export async function validateBatchEdits(
  ctx: FsBatchContext,
  input: FsBatchEditInput,
  explicitCheckpointRoot: string | null
): Promise<ValidatedBatchPlan> {
  const files = new Map<string, VirtualFileState>();
  const fileOrder: string[] = [];
  const ops: PlannedOp[] = [];
  const touchedPaths: string[] = [];
  const dryRunLines: string[] = [];
  const writtenDiskKeys = new Set<string>();
  const memTracker = { bytes: 0 };

  const assertAllowedPath = (resolved: string, label: string) => {
    if (isInsideGitInternalDir(resolved)) {
      throw new AppError(
        "FORBIDDEN_PATH",
        `${label} (${resolved}): modifying .git internal files is forbidden.`
      );
    }
    if (explicitCheckpointRoot && !isWithinDir(resolved, explicitCheckpointRoot)) {
      throw new AppError(
        "CROSS_REPO_EDIT",
        `${label} (${resolved}) is outside checkpoint_workdir (${explicitCheckpointRoot}).`
      );
    }
  };

  for (let i = 0; i < input.edits.length; i++) {
    const edit = input.edits[i]!;
    const mode = edit.mode ?? "replace";
    const label = `Edit #${i + 1}`;
    const isPathOp = mode === "delete" || mode === "rename";

    const resolvedPath = isPathOp
      ? await resolvePathNoFollowLeaf(ctx.pathGuard, edit.path)
      : await ctx.pathGuard.resolve(edit.path);
    assertAllowedPath(resolvedPath, label);

    if (mode === "delete") {
      const state = await loadVirtualState(
        files,
        fileOrder,
        resolvedPath,
        label,
        true,
        edit.expected_hash,
        memTracker,
        edit.expected_hash !== undefined
      );
      if (!state.existsNow) {
        throw new AppError("NOT_FOUND", `${label} (${edit.path}): file not found for delete.`);
      }
      if (edit.expected_hash !== undefined) {
        if (state.editCount > 0 || !state.existedOnDisk || state.initialHash !== edit.expected_hash) {
          throw new AppError("HASH_MISMATCH", `${label} (${edit.path}): file changed since last read.`, {
            current_hash: state.initialHash,
          });
        }
      }
      state.existsNow = false;
      state.dirty = true;
      state.editCount++;
      ops.push({
        kind: "delete",
        path: resolvedPath,
        canonicalKey: state.canonicalKey,
        isSymlink: state.isSymlink,
      });
      touchedPaths.push(resolvedPath);
      dryRunLines.push(`DELETE ${resolvedPath}${state.isSymlink ? " (symlink)" : ""}`);
      continue;
    }

    if (mode === "rename") {
      if (!edit.new_path || !edit.new_path.trim()) {
        throw new AppError("INVALID_INPUT", `${label} (${edit.path}): mode="rename" requires new_path.`);
      }
      const resolvedNewPath = await resolvePathNoFollowLeaf(ctx.pathGuard, edit.new_path);
      assertAllowedPath(resolvedNewPath, `${label} new_path`);

      const srcState = await loadVirtualState(
        files,
        fileOrder,
        resolvedPath,
        label,
        true,
        edit.expected_hash,
        memTracker,
        true
      );
      if (!srcState.existsNow) {
        throw new AppError("NOT_FOUND", `${label} (${edit.path}): source file not found for rename.`);
      }
      if (edit.expected_hash !== undefined) {
        if (srcState.editCount > 0 || !srcState.existedOnDisk || srcState.initialHash !== edit.expected_hash) {
          throw new AppError("HASH_MISMATCH", `${label} (${edit.path}): file changed since last read.`, {
            current_hash: srcState.initialHash,
          });
        }
      }

      const caseOnly = await isTrueCaseOnlyRename(resolvedPath, resolvedNewPath);
      const overwrite = edit.overwrite ?? false;

      if (!caseOnly) {
        const dstState = await loadVirtualState(
          files,
          fileOrder,
          resolvedNewPath,
          `${label} new_path`,
          true,
          undefined,
          memTracker,
          false
        );
        if (dstState.existsNow && !overwrite) {
          throw new AppError(
            "ALREADY_EXISTS",
            `${label} (${edit.new_path}): destination already exists. Set overwrite=true to replace it.`
          );
        }
        // Transfer virtual state from source to destination
        dstState.existsNow = true;
        dstState.isSymlink = srcState.isSymlink;
        dstState.symlinkTarget = srcState.symlinkTarget;
        dstState.currentContent = srcState.currentContent;
        dstState.eol = srcState.eol;
        dstState.originalMode = srcState.originalMode;
        dstState.dirty = true;
        dstState.editCount++;
        srcState.existsNow = false;
        srcState.dirty = true;
        srcState.editCount++;
      } else {
        // Case-only rename keeps the same canonicalKey on APFS/NTFS but updates resolvedPath casing
        srcState.resolvedPath = resolvedNewPath;
        srcState.dirty = true;
        srcState.editCount++;
      }

      const toKey = await computeCanonicalKey(resolvedNewPath);
      ops.push({
        kind: "rename",
        fromPath: resolvedPath,
        toPath: resolvedNewPath,
        fromKey: srcState.canonicalKey,
        toKey,
        caseOnly,
        overwrite,
      });
      touchedPaths.push(resolvedPath, resolvedNewPath);
      dryRunLines.push(
        `RENAME ${resolvedPath} -> ${resolvedNewPath}${caseOnly ? " (case-only two-hop)" : ""}`
      );
      continue;
    }

    // Content modes: create / overwrite / patch / replace
    const state = await loadVirtualState(
      files,
      fileOrder,
      resolvedPath,
      label,
      false,
      edit.expected_hash,
      memTracker,
      true
    );

    const prevContent = state.existsNow ? state.currentContent : "";
    const existedBeforeOp = state.existsNow;

    if (mode === "create") {
      if (edit.expected_hash !== undefined) {
        throw new AppError(
          "INVALID_INPUT",
          `${label} (${edit.path}): expected_hash is not allowed when mode="create".`
        );
      }
      if (edit.new_text === undefined) {
        throw new AppError("INVALID_INPUT", `${label} (${edit.path}): mode="create" requires new_text.`);
      }
      if (state.existsNow) {
        throw new AppError(
          "ALREADY_EXISTS",
          `${label} (${edit.path}): file already exists. Use mode="overwrite" or "replace".`
        );
      }
      memTracker.bytes += Buffer.byteLength(edit.new_text, "utf8");
      if (memTracker.bytes > MAX_BATCH_MEMORY_BYTES) {
        throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
      }
      state.existsNow = true;
      state.isSymlink = false;
      state.resolvedPath = resolvedPath;
      state.currentContent = edit.new_text;
      state.eol = detectDominantEol(edit.new_text);
      state.dirty = true;
      state.editCount++;
    } else {
      if (edit.expected_hash !== undefined) {
        if (state.editCount > 0) {
          throw new AppError(
            "INVALID_INPUT",
            `${label} (${edit.path}): expected_hash can only be checked on the first edit to a file in the batch.`
          );
        }
        if (!state.existedOnDisk || state.initialHash !== edit.expected_hash) {
          throw new AppError("HASH_MISMATCH", `${label} (${edit.path}): file changed since last read.`, {
            current_hash: state.initialHash,
          });
        }
      }

      if (mode === "overwrite") {
        if (edit.new_text === undefined) {
          throw new AppError(
            "INVALID_INPUT",
            `${label} (${edit.path}): mode="overwrite" requires new_text.`
          );
        }
        const normalized = state.existedOnDisk
          ? normalizeEol(edit.new_text, state.eol)
          : edit.new_text;
        const delta = Math.max(
          0,
          Buffer.byteLength(normalized, "utf8") - Buffer.byteLength(state.currentContent, "utf8")
        );
        memTracker.bytes += delta;
        if (memTracker.bytes > MAX_BATCH_MEMORY_BYTES) {
          throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
        }
        state.existsNow = true;
        state.isSymlink = false;
        state.resolvedPath = resolvedPath;
        state.currentContent = normalized;
        state.dirty = true;
        state.editCount++;
      } else if (mode === "patch") {
        if (!state.existsNow) {
          throw new AppError("NOT_FOUND", `${label} (${edit.path}): file not found for patch.`);
        }
        const patchText = edit.patch ?? edit.new_text;
        if (!patchText || !patchText.trim()) {
          throw new AppError(
            "INVALID_INPUT",
            `${label} (${edit.path}): mode="patch" requires patch (or new_text) unified diff.`
          );
        }
        const nextContent = applyParsedHunks(
          state.currentContent,
          state.eol,
          patchText,
          `${label} (${edit.path})`
        );
        const delta = Math.max(
          0,
          Buffer.byteLength(nextContent, "utf8") - Buffer.byteLength(state.currentContent, "utf8")
        );
        memTracker.bytes += delta;
        if (memTracker.bytes > MAX_BATCH_MEMORY_BYTES) {
          throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
        }
        state.currentContent = nextContent;
        state.dirty = true;
        state.editCount++;
      } else {
        // mode === "replace"
        if (!state.existsNow) {
          throw new AppError("NOT_FOUND", `${label} (${edit.path}): file not found for replace.`);
        }
        if (!edit.old_text || edit.old_text.length === 0) {
          throw new AppError(
            "INVALID_INPUT",
            `${label} (${edit.path}): mode="replace" requires non-empty old_text.`
          );
        }
        if (edit.new_text === undefined) {
          throw new AppError("INVALID_INPUT", `${label} (${edit.path}): mode="replace" requires new_text.`);
        }

        let searchNeedle = edit.old_text;
        let replacement = edit.new_text;
        let occurrences = state.currentContent.split(searchNeedle).length - 1;

        if (occurrences === 0 && state.eol === "\r\n" && !edit.old_text.includes("\r\n")) {
          const crlfNeedle = normalizeEol(edit.old_text, "\r\n");
          const crlfMatches = state.currentContent.split(crlfNeedle).length - 1;
          if (crlfMatches > 0) {
            searchNeedle = crlfNeedle;
            replacement = normalizeEol(edit.new_text, "\r\n");
            occurrences = crlfMatches;
          }
        }

        if (occurrences === 0) {
          throw new AppError(
            "NOT_FOUND",
            `${label} (${edit.path}): old_text not found. Read the file first to verify exact text.`
          );
        }
        if (occurrences > 1 && !edit.replace_all) {
          throw new AppError(
            "AMBIGUOUS_MATCH",
            `${label} (${edit.path}): found ${occurrences} occurrences of old_text. Provide more context or set replace_all=true.`,
            { occurrences }
          );
        }

        const nextContent = edit.replace_all
          ? state.currentContent.replaceAll(searchNeedle, () => replacement)
          : state.currentContent.replace(searchNeedle, () => replacement);
        const delta = Math.max(
          0,
          Buffer.byteLength(nextContent, "utf8") - Buffer.byteLength(state.currentContent, "utf8")
        );
        memTracker.bytes += delta;
        if (memTracker.bytes > MAX_BATCH_MEMORY_BYTES) {
          throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
        }
        state.currentContent = nextContent;
        state.dirty = true;
        state.editCount++;
      }
    }

    const isFirstWrite = !writtenDiskKeys.has(state.canonicalKey);
    writtenDiskKeys.add(state.canonicalKey);
    ops.push({
      kind: "write",
      path: state.resolvedPath,
      canonicalKey: state.canonicalKey,
      existedBeforeOp,
      content: state.currentContent,
      mode: state.originalMode,
      expectedMtimeMs: isFirstWrite && state.existedOnDisk ? state.originalMtimeMs : null,
      expectedSize: isFirstWrite && state.existedOnDisk ? state.originalSize : null,
      isFirstWriteToDiskPath: isFirstWrite,
    });
    touchedPaths.push(state.resolvedPath);
    dryRunLines.push(buildCompactDiff(state.resolvedPath, prevContent, state.currentContent));
  }

  return { files, fileOrder, ops, touchedPaths, dryRunLines };
}
