import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AppError } from "../errors.js";
import { createGitCheckpoint, resolveGitTopLevel } from "../git/checkpoint.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import { checkCommandSafety } from "../security/command-guard.js";
import { type FsToolsContext, handleFsRead } from "./fs.js";
import type { ShellRunner } from "./shell.js";

const TWO_MB = 2 * 1024 * 1024;
const MAX_BATCH_MEMORY_BYTES = 16 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8192;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export interface FsReadManyItem {
  path: string;
  mode?: "full" | "outline";
  start_line?: number;
  end_line?: number;
  max_lines?: number;
}

export interface FsReadManyInput {
  items: FsReadManyItem[];
  mode?: "full" | "outline";
  continue_on_error?: boolean;
}

export interface FsBatchEditItem {
  path: string;
  mode?: "replace" | "create" | "overwrite" | "patch";
  old_text?: string;
  new_text?: string;
  patch?: string;
  replace_all?: boolean;
  expected_hash?: string;
}

export interface FsBatchEditInput {
  edits: FsBatchEditItem[];
  dry_run?: boolean;
  auto_checkpoint?: boolean;
  checkpoint_workdir?: string;
  verify_cmds?: string[];
  verify_cwd?: string;
  verify_session_id?: string;
  rollback_on_verify_fail?: boolean;
}

export interface FsBatchContext extends FsToolsContext {
  stateDir?: string;
  shellRunner?: ShellRunner;
}

interface VirtualFileState {
  canonicalKey: string;
  resolvedPath: string;
  existedOnDisk: boolean;
  existsNow: boolean;
  originalBuffer: Buffer | null;
  originalMode: number | null;
  originalMtimeMs: number | null;
  originalSize: number | null;
  initialHash: string | null;
  eol: "\r\n" | "\n";
  currentContent: string;
  dirty: boolean;
  createdNew: boolean;
  editCount: number;
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function decodeStrictUtf8(buf: Buffer, filePath: string): string {
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    throw new AppError(
      "BINARY_FILE",
      `File is not valid UTF-8 text (refusing lossy decode): ${filePath}`
    );
  }
}

function detectDominantEol(text: string): "\r\n" | "\n" {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlfCount > lfOnlyCount ? "\r\n" : "\n";
}

function normalizeEol(text: string, targetEol: "\r\n" | "\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return targetEol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

function isInsideGitInternalDir(resolvedPath: string): boolean {
  const segments = resolvedPath.split(path.sep);
  return segments.some((seg) => seg.toLowerCase() === ".git");
}

function isWithinDir(targetPath: string, parentDir: string): boolean {
  const normTarget =
    process.platform === "win32" || process.platform === "darwin"
      ? path.resolve(targetPath).toLowerCase()
      : path.resolve(targetPath);
  const normParent =
    process.platform === "win32" || process.platform === "darwin"
      ? path.resolve(parentDir).toLowerCase()
      : path.resolve(parentDir);
  return normTarget === normParent || normTarget.startsWith(normParent + path.sep);
}

async function nearestExistingAncestor(targetPath: string): Promise<string> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      await fsp.lstat(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

async function computeCanonicalKey(resolvedPath: string): Promise<string> {
  const ancestor = await nearestExistingAncestor(resolvedPath);
  let realAncestor = ancestor;
  try {
    realAncestor = await fsp.realpath(ancestor);
  } catch {
    // fallback to resolved ancestor
  }
  const rel = path.relative(ancestor, resolvedPath);
  const full = rel ? path.join(realAncestor, rel) : realAncestor;
  return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
}

function buildCompactDiff(filePath: string, oldText: string, newText: string): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let oldSuffix = oldLines.length - 1;
  let newSuffix = newLines.length - 1;
  while (oldSuffix >= prefix && newSuffix >= prefix && oldLines[oldSuffix] === newLines[newSuffix]) {
    oldSuffix--;
    newSuffix--;
  }
  const removed = oldLines.slice(prefix, oldSuffix + 1).map((l) => `-${l}`);
  const added = newLines.slice(prefix, newSuffix + 1).map((l) => `+${l}`);
  return [
    `--- a/${path.basename(filePath)}`,
    `+++ b/${path.basename(filePath)}`,
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
    ...removed,
    ...added,
  ].join("\n");
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function atomicWriteWithRetry(
  filePath: string,
  content: Buffer | string,
  preserveMode?: number | null
): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.gemini-use-${crypto.randomUUID()}.tmp`);

  try {
    await fsp.writeFile(
      tmpFile,
      content,
      typeof content === "string"
        ? { encoding: "utf8", mode: preserveMode ?? 0o644 }
        : { mode: preserveMode ?? 0o644 }
    );
    if (preserveMode !== undefined && preserveMode !== null) {
      await fsp.chmod(tmpFile, preserveMode).catch(() => {});
    }

    const backoffs = [25, 50, 100];
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      try {
        await fsp.rename(tmpFile, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code && RENAME_RETRY_CODES.has(code) && attempt < backoffs.length) {
          await sleep(backoffs[attempt]!);
          continue;
        }
        throw err;
      }
    }
  } finally {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
  }
}

async function mkdirTrackingCreated(dirPath: string): Promise<string[]> {
  const toCreate: string[] = [];
  let cur = path.resolve(dirPath);
  while (true) {
    try {
      await fsp.stat(cur);
      break;
    } catch {
      toCreate.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  toCreate.reverse();
  const created: string[] = [];
  for (const d of toCreate) {
    try {
      await fsp.mkdir(d);
      created.push(d);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
  }
  return created;
}

/**
 * Lightweight zero-dependency structural outline extractor for TS/JS, Python, Go, Rust, and Markdown.
 */
export function extractFileOutline(filePath: string, content: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const entries: Array<{ line: number; text: string }> = [];

  const isTsJs = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext);
  const isPy = ext === ".py";
  const isGo = ext === ".go";
  const isRust = ext === ".rs";
  const isMd = ext === ".md" || ext === ".mdx";

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (isMd) {
      if (/^#{1,4}\s+\S/.test(trimmed)) {
        entries.push({ line: idx + 1, text: trimmed });
      }
      continue;
    }

    if (isTsJs) {
      if (
        /^(export\s+)?(default\s+)?(async\s+)?(function|class|interface|type|enum|const|let|abstract\s+class)\s+[A-Za-z_$]/.test(
          trimmed
        ) ||
        (/^\s{2}(public|private|protected|static|async|readonly)?\s*[A-Za-z_$][\w$]*\s*(\(|<)/.test(
          raw
        ) &&
          !trimmed.startsWith("if") &&
          !trimmed.startsWith("for") &&
          !trimmed.startsWith("while") &&
          !trimmed.startsWith("switch") &&
          !trimmed.startsWith("return"))
      ) {
        entries.push({ line: idx + 1, text: trimmed.replace(/\{[\s\S]*$/, "{ ... }") });
      }
      continue;
    }

    if (isPy) {
      if (/^(async\s+)?(def|class)\s+[A-Za-z_]/.test(trimmed)) {
        entries.push({ line: idx + 1, text: trimmed });
      }
      continue;
    }

    if (isGo) {
      if (/^(func|type|const|var)\s+/.test(trimmed)) {
        entries.push({ line: idx + 1, text: trimmed.replace(/\{[\s\S]*$/, "{ ... }") });
      }
      continue;
    }

    if (isRust) {
      if (/^(pub(\([^)]*\))?\s+)?(async\s+)?(fn|struct|enum|trait|impl|mod|type)\s+/.test(trimmed)) {
        entries.push({ line: idx + 1, text: trimmed.replace(/\{[\s\S]*$/, "{ ... }") });
      }
      continue;
    }

    if (/^(export|pub|public|def|func|fn|class|struct|interface|type|enum)\s+/.test(trimmed)) {
      entries.push({ line: idx + 1, text: trimmed.slice(0, 120) });
    }
  }

  const hash = sha256Hex(content);
  if (entries.length === 0) {
    return `Outline: ${filePath} (${lines.length} lines, sha256: ${hash})\n(no top-level symbols detected; use mode="full" to read)`;
  }
  const width = String(lines.length).length;
  const body = entries
    .slice(0, 200)
    .map((e) => `${String(e.line).padStart(width, " ")} | ${e.text}`)
    .join("\n");
  return `Outline: ${filePath} (${entries.length} symbols, ${lines.length} lines, sha256: ${hash})\n${body}`;
}

interface ParsedHunk {
  oldStartHint: number | null;
  oldLines: string[];
  newLines: string[];
}

function parseUnifiedDiffHunks(patchText: string): ParsedHunk[] {
  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  const hunks: ParsedHunk[] = [];
  let current: ParsedHunk | null = null;

  for (const line of lines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git ")) {
      continue;
    }
    const headerMatch = line.match(/^@@\s*-(\d+)(?:,\d+)?\s*\+\d+(?:,\d+)?\s*@@/);
    if (headerMatch) {
      if (current) hunks.push(current);
      current = {
        oldStartHint: Number(headerMatch[1]) - 1,
        oldLines: [],
        newLines: [],
      };
      continue;
    }
    if (!current) {
      if (line.startsWith(" ") || line.startsWith("-") || line.startsWith("+")) {
        current = { oldStartHint: null, oldLines: [], newLines: [] };
      } else {
        continue;
      }
    }
    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }
    if (line.startsWith("-")) {
      current.oldLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      current.newLines.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      const ctxLine = line.slice(1);
      current.oldLines.push(ctxLine);
      current.newLines.push(ctxLine);
    } else if (line === "" && current.oldLines.length + current.newLines.length > 0) {
      current.oldLines.push("");
      current.newLines.push("");
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

function applyParsedHunks(
  content: string,
  eol: "\r\n" | "\n",
  patchText: string,
  editLabel: string
): string {
  const hunks = parseUnifiedDiffHunks(patchText);
  if (hunks.length === 0) {
    throw new AppError(
      "INVALID_INPUT",
      `${editLabel}: patch contains no valid unified diff hunks (expected @@ ... @@ or +/-/space lines).`
    );
  }

  let fileLines = content.replace(/\r\n/g, "\n").split("\n");

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx]!;
    if (hunk.oldLines.length === 0) {
      const insertAt =
        hunk.oldStartHint !== null
          ? Math.max(0, Math.min(hunk.oldStartHint, fileLines.length))
          : fileLines.length;
      fileLines.splice(insertAt, 0, ...hunk.newLines);
      continue;
    }

    const exactMatches: number[] = [];
    const trimmedMatches: number[] = [];
    const maxStart = fileLines.length - hunk.oldLines.length;

    for (let pos = 0; pos <= maxStart; pos++) {
      let exact = true;
      let trimmed = true;
      for (let k = 0; k < hunk.oldLines.length; k++) {
        const a = fileLines[pos + k]!;
        const b = hunk.oldLines[k]!;
        if (a !== b) exact = false;
        if (a.trimEnd() !== b.trimEnd()) trimmed = false;
        if (!exact && !trimmed) break;
      }
      if (exact) exactMatches.push(pos);
      else if (trimmed) trimmedMatches.push(pos);
    }

    const candidates = exactMatches.length > 0 ? exactMatches : trimmedMatches;
    if (candidates.length === 0) {
      throw new AppError(
        "NOT_FOUND",
        `${editLabel}: patch hunk #${hIdx + 1} context did not match target file.`
      );
    }

    let chosenPos = candidates[0]!;
    if (candidates.length > 1) {
      if (hunk.oldStartHint !== null) {
        const sorted = [...candidates].sort(
          (a, b) => Math.abs(a - hunk.oldStartHint!) - Math.abs(b - hunk.oldStartHint!)
        );
        if (
          Math.abs(sorted[0]! - hunk.oldStartHint) ===
          Math.abs(sorted[1]! - hunk.oldStartHint)
        ) {
          throw new AppError(
            "AMBIGUOUS_MATCH",
            `${editLabel}: patch hunk #${hIdx + 1} matched ${candidates.length} locations ambiguously.`
          );
        }
        chosenPos = sorted[0]!;
      } else {
        throw new AppError(
          "AMBIGUOUS_MATCH",
          `${editLabel}: patch hunk #${hIdx + 1} matched ${candidates.length} locations; add @@ -line @@ header or more context.`
        );
      }
    }

    fileLines = [
      ...fileLines.slice(0, chosenPos),
      ...hunk.newLines,
      ...fileLines.slice(chosenPos + hunk.oldLines.length),
    ];
  }

  return normalizeEol(fileLines.join("\n"), eol);
}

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

  // === Phase 1: Pre-flight validation & in-memory virtual planning ===
  const files = new Map<string, VirtualFileState>();
  const fileOrder: string[] = [];
  let totalBufferedBytes = 0;

  for (let i = 0; i < input.edits.length; i++) {
    const edit = input.edits[i]!;
    const mode = edit.mode ?? "replace";
    const resolvedPath = await ctx.pathGuard.resolve(edit.path);

    if (isInsideGitInternalDir(resolvedPath)) {
      throw new AppError(
        "FORBIDDEN_PATH",
        `Edit #${i + 1} (${edit.path}): modifying .git internal files is forbidden.`
      );
    }

    if (explicitCheckpointRoot && !isWithinDir(resolvedPath, explicitCheckpointRoot)) {
      throw new AppError(
        "CROSS_REPO_EDIT",
        `Edit #${i + 1} (${resolvedPath}) is outside checkpoint_workdir (${explicitCheckpointRoot}).`
      );
    }

    const canonicalKey = await computeCanonicalKey(resolvedPath);
    let state = files.get(canonicalKey);

    if (!state) {
      let lstatInfo: fs.Stats | null = null;
      try {
        lstatInfo = await fsp.lstat(resolvedPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      if (lstatInfo?.isSymbolicLink()) {
        throw new AppError(
          "SYMLINK_NOT_ALLOWED",
          `Edit #${i + 1} (${resolvedPath}): refusing to edit symlink target directly.`
        );
      }
      if (lstatInfo?.isDirectory()) {
        throw new AppError(
          "INVALID_INPUT",
          `Edit #${i + 1} (${resolvedPath}): target path is a directory.`
        );
      }

      let originalBuffer: Buffer | null = null;
      let originalText = "";
      let initialHash: string | null = null;
      let eol: "\r\n" | "\n" = "\n";

      if (lstatInfo) {
        if (lstatInfo.size > TWO_MB) {
          if (edit.expected_hash !== undefined) {
            throw new AppError(
              "INVALID_INPUT",
              `Edit #${i + 1} (${resolvedPath}): expected_hash is not supported for files >2MB.`
            );
          }
          if (totalBufferedBytes + lstatInfo.size > MAX_BATCH_MEMORY_BYTES) {
            throw new AppError(
              "BATCH_TOO_LARGE",
              `Edit #${i + 1} (${resolvedPath}): batch memory limit (16MB) exceeded.`
            );
          }
        }
        originalBuffer = await fsp.readFile(resolvedPath);
        totalBufferedBytes += originalBuffer.length;
        if (totalBufferedBytes > MAX_BATCH_MEMORY_BYTES) {
          throw new AppError(
            "BATCH_TOO_LARGE",
            `Edit #${i + 1} (${resolvedPath}): batch memory limit (16MB) exceeded.`
          );
        }
        if (isBinaryBuffer(originalBuffer)) {
          throw new AppError(
            "BINARY_FILE",
            `Edit #${i + 1} (${resolvedPath}): refusing to edit binary file.`
          );
        }
        originalText = decodeStrictUtf8(originalBuffer, resolvedPath);
        initialHash = sha256Hex(originalText);
        eol = detectDominantEol(originalText);
      }

      state = {
        canonicalKey,
        resolvedPath,
        existedOnDisk: Boolean(lstatInfo),
        existsNow: Boolean(lstatInfo),
        originalBuffer,
        originalMode: lstatInfo ? lstatInfo.mode : null,
        originalMtimeMs: lstatInfo ? lstatInfo.mtimeMs : null,
        originalSize: lstatInfo ? lstatInfo.size : null,
        initialHash,
        eol,
        currentContent: originalText,
        dirty: false,
        createdNew: false,
        editCount: 0,
      };
      files.set(canonicalKey, state);
      fileOrder.push(canonicalKey);
    }

    if (mode === "create") {
      if (edit.expected_hash !== undefined) {
        throw new AppError(
          "INVALID_INPUT",
          `Edit #${i + 1} (${edit.path}): expected_hash is not allowed when mode="create".`
        );
      }
      if (edit.new_text === undefined) {
        throw new AppError("INVALID_INPUT", `Edit #${i + 1} (${edit.path}): mode="create" requires new_text.`);
      }
      if (state.existsNow) {
        throw new AppError(
          "ALREADY_EXISTS",
          `Edit #${i + 1} (${edit.path}): file already exists. Use mode="overwrite" or "replace".`
        );
      }
      totalBufferedBytes += Buffer.byteLength(edit.new_text, "utf8");
      if (totalBufferedBytes > MAX_BATCH_MEMORY_BYTES) {
        throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
      }
      state.existsNow = true;
      state.createdNew = !state.existedOnDisk;
      state.currentContent = edit.new_text;
      state.eol = detectDominantEol(edit.new_text);
      state.dirty = true;
      state.editCount++;
      continue;
    }

    if (edit.expected_hash !== undefined) {
      if (state.editCount > 0) {
        throw new AppError(
          "INVALID_INPUT",
          `Edit #${i + 1} (${edit.path}): expected_hash can only be checked on the first edit to a file in the batch.`
        );
      }
      if (!state.existedOnDisk || state.initialHash !== edit.expected_hash) {
        throw new AppError("HASH_MISMATCH", `Edit #${i + 1} (${edit.path}): file changed since last read.`, {
          current_hash: state.initialHash,
        });
      }
    }

    if (mode === "overwrite") {
      if (edit.new_text === undefined) {
        throw new AppError(
          "INVALID_INPUT",
          `Edit #${i + 1} (${edit.path}): mode="overwrite" requires new_text.`
        );
      }
      const normalized = state.existedOnDisk
        ? normalizeEol(edit.new_text, state.eol)
        : edit.new_text;
      const delta = Math.max(
        0,
        Buffer.byteLength(normalized, "utf8") - Buffer.byteLength(state.currentContent, "utf8")
      );
      totalBufferedBytes += delta;
      if (totalBufferedBytes > MAX_BATCH_MEMORY_BYTES) {
        throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
      }
      state.existsNow = true;
      state.createdNew = !state.existedOnDisk;
      state.currentContent = normalized;
      state.dirty = true;
      state.editCount++;
      continue;
    }

    if (mode === "patch") {
      if (!state.existsNow) {
        throw new AppError("NOT_FOUND", `Edit #${i + 1} (${edit.path}): file not found for patch.`);
      }
      const patchText = edit.patch ?? edit.new_text;
      if (!patchText || !patchText.trim()) {
        throw new AppError(
          "INVALID_INPUT",
          `Edit #${i + 1} (${edit.path}): mode="patch" requires patch (or new_text) unified diff.`
        );
      }
      const nextContent = applyParsedHunks(
        state.currentContent,
        state.eol,
        patchText,
        `Edit #${i + 1} (${edit.path})`
      );
      const delta = Math.max(
        0,
        Buffer.byteLength(nextContent, "utf8") - Buffer.byteLength(state.currentContent, "utf8")
      );
      totalBufferedBytes += delta;
      if (totalBufferedBytes > MAX_BATCH_MEMORY_BYTES) {
        throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
      }
      state.currentContent = nextContent;
      state.dirty = true;
      state.editCount++;
      continue;
    }

    // mode === "replace"
    if (!state.existsNow) {
      throw new AppError("NOT_FOUND", `Edit #${i + 1} (${edit.path}): file not found for replace.`);
    }
    if (!edit.old_text || edit.old_text.length === 0) {
      throw new AppError(
        "INVALID_INPUT",
        `Edit #${i + 1} (${edit.path}): mode="replace" requires non-empty old_text.`
      );
    }
    if (edit.new_text === undefined) {
      throw new AppError("INVALID_INPUT", `Edit #${i + 1} (${edit.path}): mode="replace" requires new_text.`);
    }

    let searchNeedle = edit.old_text;
    let replacement = edit.new_text;
    let occurrences = state.currentContent.split(searchNeedle).length - 1;

    // Fallback EOL matching for Windows CRLF repos when LLM emits LF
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
        `Edit #${i + 1} (${edit.path}): old_text not found. Read the file first to verify exact text.`
      );
    }
    if (occurrences > 1 && !edit.replace_all) {
      throw new AppError(
        "AMBIGUOUS_MATCH",
        `Edit #${i + 1} (${edit.path}): found ${occurrences} occurrences of old_text. Provide more context or set replace_all=true.`,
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
    totalBufferedBytes += delta;
    if (totalBufferedBytes > MAX_BATCH_MEMORY_BYTES) {
      throw new AppError("BATCH_TOO_LARGE", "Batch memory limit (16MB) exceeded.");
    }

    state.currentContent = nextContent;
    state.dirty = true;
    state.editCount++;
  }

  const dirtyFiles = fileOrder.map((k) => files.get(k)!).filter((f) => f.dirty);

  if (dryRun) {
    const diffs = dirtyFiles.map((f) =>
      buildCompactDiff(
        f.resolvedPath,
        f.originalBuffer ? f.originalBuffer.toString("utf8") : "",
        f.currentContent
      )
    );
    const outBuf = new BoundedOutputBuffer(ctx.maxOutputChars, ctx.headRatio);
    outBuf.append(
      `Dry-run fs_batch_edit (${dirtyFiles.length} file(s), ${input.edits.length} edit(s)):\n\n${diffs.join("\n\n")}`
    );
    return outBuf.render();
  }

  // === Phase 2: Auto-checkpoint + TOCTOU re-check + atomic commit with reverse rollback ===
  const checkpoints: Record<string, string> = {};
  const skippedCheckpoints: string[] = [];

  if (explicitCheckpointRoot) {
    const cp = await createGitCheckpoint(explicitCheckpointRoot, "fs_batch_edit", ctx.stateDir);
    checkpoints[explicitCheckpointRoot] = cp.checkpoint_id;
  } else if (autoCheckpoint) {
    const discoveredRoots = new Set<string>();
    for (const f of dirtyFiles) {
      const ancestor = await nearestExistingAncestor(path.dirname(f.resolvedPath));
      try {
        const root = await resolveGitTopLevel(ancestor);
        discoveredRoots.add(root);
      } catch (err) {
        if (err instanceof AppError && err.code === "NOT_GIT_REPO") {
          skippedCheckpoints.push(`${f.resolvedPath} (not in a Git repo)`);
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

  interface AppliedRecord {
    file: VirtualFileState;
    createdDirs: string[];
  }
  const applied: AppliedRecord[] = [];

  const rollbackApplied = async (): Promise<string[]> => {
    const rollbackErrors: string[] = [];
    for (let i = applied.length - 1; i >= 0; i--) {
      const rec = applied[i]!;
      try {
        if (rec.file.existedOnDisk && rec.file.originalBuffer !== null) {
          await atomicWriteWithRetry(
            rec.file.resolvedPath,
            rec.file.originalBuffer,
            rec.file.originalMode
          );
        } else {
          await fsp.rm(rec.file.resolvedPath, { force: true });
          for (let j = rec.createdDirs.length - 1; j >= 0; j--) {
            await fsp.rmdir(rec.createdDirs[j]!).catch(() => {});
          }
        }
      } catch (rbErr) {
        rollbackErrors.push(
          `${rec.file.resolvedPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
        );
      }
    }
    return rollbackErrors;
  };

  try {
    for (const f of dirtyFiles) {
      // TOCTOU re-check immediately before write
      let curStat: fs.Stats | null = null;
      try {
        curStat = await fsp.lstat(f.resolvedPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      if (curStat?.isSymbolicLink()) {
        throw new AppError("SYMLINK_NOT_ALLOWED", `TOCTOU: ${f.resolvedPath} became a symlink.`);
      }

      if (f.existedOnDisk) {
        if (
          !curStat ||
          curStat.mtimeMs !== f.originalMtimeMs ||
          curStat.size !== f.originalSize
        ) {
          throw new AppError(
            "CONCURRENT_MODIFICATION",
            `File modified externally during batch edit: ${f.resolvedPath}`
          );
        }
        await atomicWriteWithRetry(f.resolvedPath, f.currentContent, f.originalMode);
        applied.push({ file: f, createdDirs: [] });
      } else {
        if (curStat) {
          throw new AppError(
            "ALREADY_EXISTS",
            `TOCTOU: file was created externally before batch commit: ${f.resolvedPath}`
          );
        }
        const createdDirs = await mkdirTrackingCreated(path.dirname(f.resolvedPath));
        const fh = await fsp.open(f.resolvedPath, "wx", 0o644);
        try {
          await fh.writeFile(f.currentContent, "utf8");
        } finally {
          await fh.close();
        }
        applied.push({ file: f, createdDirs });
      }
    }
  } catch (err) {
    const rollbackErrors = await rollbackApplied();
    const baseMsg = err instanceof Error ? err.message : String(err);
    const rbSummary =
      rollbackErrors.length === 0
        ? `Rolled back ${applied.length} already-written file(s) cleanly.`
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
    if (!verifyRes.allOk && input.rollback_on_verify_fail) {
      const rbErrors = await rollbackApplied();
      rolledBack = rbErrors.length === 0;
    }

    verification = {
      ok: verifyRes.allOk,
      rolled_back: rolledBack,
      output: verifyRes.rendered,
    };
  }

  const fileSummaries = dirtyFiles.map((f) => ({
    path: f.resolvedPath,
    action: f.existedOnDisk ? "updated" : "created",
    edits: f.editCount,
    lines: f.currentContent.split(/\r?\n/).length,
    sha256: sha256Hex(f.currentContent),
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
}
