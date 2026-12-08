import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { AppError } from "../errors.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import type { PathGuard } from "../security/path-guard.js";

const execFileAsync = promisify(execFile);
const TWO_MB = 2 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8192;
const TREE_MAX_CHARS = 8_000;
const TREE_PER_DIR_CAP = 50;
const DEFAULT_TREE_IGNORES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  "__pycache__",
  ".venv",
]);

export interface FsToolsContext {
  pathGuard: PathGuard;
  maxOutputChars: number;
  headRatio: number;
}

export interface FsReadInput {
  path: string;
  start_line?: number;
  end_line?: number;
  max_lines?: number;
  depth?: number;
  max_entries?: number;
}

async function detectGitRoot(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      timeout: 3_000,
    });
    const top = stdout.trim();
    return top ? fs.realpathSync(top) : null;
  } catch {
    return null;
  }
}

async function filterGitIgnored(gitRoot: string, relPaths: string[]): Promise<Set<string>> {
  const ignored = new Set<string>();
  if (relPaths.length === 0) return ignored;
  try {
    const { spawn } = await import("node:child_process");
    const out = await new Promise<string>((resolve) => {
      const child = spawn("git", ["check-ignore", "-z", "--stdin"], {
        cwd: gitRoot,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      const timer = setTimeout(() => {
        child.kill();
        resolve("");
      }, 3_000);
      timer.unref();
      child.once("close", () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      child.once("error", () => {
        clearTimeout(timer);
        resolve("");
      });
      child.stdin.end(`${relPaths.join("\0")}\0`);
    });
    for (const entry of out.split("\0")) {
      if (entry) ignored.add(entry);
    }
  } catch {
    // Non-fatal fallback to default ignores
  }
  return ignored;
}

async function renderDirectoryTree(
  ctx: FsToolsContext,
  rootDir: string,
  depth: number,
  maxEntries: number
): Promise<string> {
  const clampedDepth = Math.max(1, Math.min(depth, 4));
  const clampedMaxEntries = Math.max(1, Math.min(maxEntries, 500));
  const gitRoot = await detectGitRoot(rootDir);

  const visited = new Set<string>();
  try {
    const rootSt = await fsp.stat(rootDir, { bigint: true });
    visited.add(`${rootSt.dev}:${rootSt.ino}`);
  } catch {
    // ignore
  }

  interface QueueNode {
    dir: string;
    relPrefix: string;
    level: number;
  }

  const queue: QueueNode[] = [{ dir: rootDir, relPrefix: "", level: 1 }];
  const treeLines: string[] = [];
  let emittedEntries = 0;
  let truncatedByEntries = false;
  let truncatedByChars = false;
  let skippedIgnored = 0;
  let skippedSymlinks = 0;
  let currentChars = 0;

  while (queue.length > 0 && !truncatedByEntries && !truncatedByChars) {
    const node = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(node.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name)
    );

    const candidateNames: Array<{ ent: fs.Dirent; fullPath: string; relFromGit?: string }> = [];
    const gitCheckBatch: string[] = [];

    for (const ent of entries) {
      if (DEFAULT_TREE_IGNORES.has(ent.name)) {
        skippedIgnored++;
        continue;
      }
      const fullPath = path.join(node.dir, ent.name);
      let relFromGit: string | undefined;
      if (gitRoot) {
        const rel = path.relative(gitRoot, fullPath).split(path.sep).join("/");
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          relFromGit = rel;
          gitCheckBatch.push(rel);
        }
      }
      candidateNames.push({ ent, fullPath, relFromGit });
    }

    const gitIgnored = gitRoot ? await filterGitIgnored(gitRoot, gitCheckBatch) : new Set<string>();

    let dirShown = 0;
    let dirHidden = 0;
    const indent = "  ".repeat(node.level - 1);

    for (const item of candidateNames) {
      if (item.relFromGit && gitIgnored.has(item.relFromGit)) {
        skippedIgnored++;
        continue;
      }

      if (dirShown >= TREE_PER_DIR_CAP) {
        dirHidden++;
        continue;
      }

      if (emittedEntries >= clampedMaxEntries) {
        truncatedByEntries = true;
        break;
      }

      let isDir = item.ent.isDirectory();
      let realTarget = item.fullPath;

      if (item.ent.isSymbolicLink()) {
        try {
          realTarget = await ctx.pathGuard.resolve(item.fullPath);
          const st = await fsp.stat(realTarget, { bigint: true });
          isDir = st.isDirectory();
          if (isDir) {
            const key = `${st.dev}:${st.ino}`;
            if (visited.has(key)) {
              skippedSymlinks++;
              continue;
            }
            visited.add(key);
          }
        } catch {
          skippedSymlinks++;
          continue;
        }
      } else if (isDir) {
        try {
          const st = await fsp.stat(item.fullPath, { bigint: true });
          const key = `${st.dev}:${st.ino}`;
          if (visited.has(key)) continue;
          visited.add(key);
        } catch {
          continue;
        }
      }

      const relDisplay = node.relPrefix ? `${node.relPrefix}/${item.ent.name}` : item.ent.name;
      const line = `${indent}${relDisplay}${isDir ? "/" : ""}`;
      if (currentChars + line.length + 1 > TREE_MAX_CHARS) {
        truncatedByChars = true;
        break;
      }

      treeLines.push(line);
      currentChars += line.length + 1;
      emittedEntries++;
      dirShown++;

      if (isDir && node.level < clampedDepth) {
        queue.push({ dir: realTarget, relPrefix: relDisplay, level: node.level + 1 });
      }
    }

    if (dirHidden > 0 && !truncatedByChars) {
      const marker = `${indent}(+${dirHidden} more in ${node.relPrefix || "."})`;
      if (currentChars + marker.length + 1 <= TREE_MAX_CHARS) {
        treeLines.push(marker);
        currentChars += marker.length + 1;
      }
    }
  }

  const flags: string[] = [];
  if (truncatedByEntries) flags.push(`max_entries=${clampedMaxEntries} reached`);
  if (truncatedByChars) flags.push(`char_cap=${TREE_MAX_CHARS} reached`);
  if (skippedIgnored > 0) flags.push(`ignored=${skippedIgnored}`);
  if (skippedSymlinks > 0) flags.push(`skipped_symlinks=${skippedSymlinks}`);

  const header = `Directory Tree: ${rootDir} (depth=${clampedDepth}, entries=${emittedEntries}${flags.length > 0 ? `, ${flags.join(", ")}` : ""})`;
  return `${header}\n${treeLines.join("\n")}`;
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

async function assertNotBinary(filePath: string): Promise<void> {
  const fh = await fsp.open(filePath, "r");
  try {
    const sample = Buffer.alloc(BINARY_SAMPLE_BYTES);
    const { bytesRead } = await fh.read(sample, 0, BINARY_SAMPLE_BYTES, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (sample[i] === 0) {
        throw new AppError("BINARY_FILE", `Refusing to read binary file: ${filePath}`);
      }
    }
  } finally {
    await fh.close();
  }
}

export async function handleFsRead(ctx: FsToolsContext, input: FsReadInput): Promise<string> {
  const filePath = await ctx.pathGuard.resolve(input.path);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AppError("NOT_FOUND", `File or directory not found: ${filePath}`);
    }
    throw err;
  }

  if (stat.isDirectory()) {
    if (input.depth !== undefined && input.depth > 1) {
      return renderDirectoryTree(ctx, filePath, input.depth, input.max_entries ?? 200);
    }
    const entries = await fsp.readdir(filePath, { withFileTypes: true });
    const formatted = entries
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    return `Directory: ${filePath} (${formatted.length} entries)\n${formatted.join("\n")}`;
  }

  await assertNotBinary(filePath);

  const start = Math.max(1, input.start_line ?? 1);
  const maxLines = Math.max(1, Math.min(input.max_lines ?? 250, 2000));
  const requestedEnd = input.end_line ?? start + maxLines - 1;
  if (requestedEnd < start) {
    throw new AppError("INVALID_INPUT", `end_line (${requestedEnd}) must be >= start_line (${start}).`);
  }

  const outBuf = new BoundedOutputBuffer(ctx.maxOutputChars, ctx.headRatio);

  // Small/medium files (<= 2MB): read full content and compute exact full-file sha256
  if (stat.size <= TWO_MB) {
    const raw = await fsp.readFile(filePath, "utf8");
    const hash = sha256Hex(raw);
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const end = Math.min(totalLines, requestedEnd);

    if (start > totalLines) {
      return `File: ${filePath} | lines ${totalLines} total | sha256: ${hash}\n[start_line ${start} exceeds file length]`;
    }

    const width = String(end).length;
    const slice = lines
      .slice(start - 1, end)
      .map((line, idx) => `${String(start + idx).padStart(width, " ")} | ${line}`)
      .join("\n");

    outBuf.append(`File: ${filePath} | lines ${start}-${end} of ${totalLines} | sha256: ${hash}\n${slice}`);
    return outBuf.render();
  }

  // Large files (> 2MB): stream line-by-line up to requestedEnd and close early; sha256 is null
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const collected: Array<{ lineNo: number; text: string }> = [];
  let lineNo = 0;

  try {
    for await (const line of rl) {
      lineNo++;
      if (lineNo >= start && lineNo <= requestedEnd) {
        collected.push({ lineNo, text: line });
      }
      if (lineNo >= requestedEnd) {
        rl.close();
        stream.destroy();
        break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (collected.length === 0) {
    return `File: ${filePath} | streamed (${stat.size} bytes) | sha256: null\n[start_line ${start} exceeds file length]`;
  }

  const endLine = collected[collected.length - 1].lineNo;
  const width = String(endLine).length;
  const body = collected
    .map((item) => `${String(item.lineNo).padStart(width, " ")} | ${item.text}`)
    .join("\n");

  outBuf.append(
    `File: ${filePath} | lines ${start}-${endLine} (streamed >2MB, ${stat.size} bytes) | sha256: null\n${body}`
  );
  return outBuf.render();
}

export interface FsEditInput {
  path: string;
  mode?: "replace" | "create" | "overwrite";
  old_text?: string;
  new_text: string;
  replace_all?: boolean;
  expected_hash?: string;
  dry_run?: boolean;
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

async function atomicWriteFile(filePath: string, content: string, preserveMode?: number): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.gemini-use-${crypto.randomUUID()}.tmp`);

  try {
    await fsp.writeFile(tmpFile, content, { encoding: "utf8", mode: preserveMode ?? 0o644 });
    if (preserveMode !== undefined) {
      await fsp.chmod(tmpFile, preserveMode).catch(() => {});
    }
    await fsp.rename(tmpFile, filePath);
  } catch (err) {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
    throw err;
  }
}

export async function handleFsEdit(ctx: FsToolsContext, input: FsEditInput): Promise<string> {
  const filePath = await ctx.pathGuard.resolve(input.path);
  const mode = input.mode ?? "replace";
  const dryRun = input.dry_run ?? false;

  if (mode === "create") {
    if (input.expected_hash !== undefined) {
      throw new AppError("INVALID_INPUT", `expected_hash is not allowed when mode="create".`);
    }
    if (dryRun) {
      return `Dry-run (create) ${filePath}:\n${buildCompactDiff(filePath, "", input.new_text)}`;
    }
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await fsp.writeFile(filePath, input.new_text, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new AppError(
          "ALREADY_EXISTS",
          `File already exists: ${filePath}. Use mode="overwrite" or mode="replace".`
        );
      }
      throw err;
    }
    const hash = sha256Hex(input.new_text);
    const lineCount = input.new_text.split(/\r?\n/).length;
    return `Created ${filePath} (${lineCount} lines, sha256: ${hash}).`;
  }

  let existingStat: fs.Stats | null = null;
  let original = "";
  try {
    existingStat = await fsp.stat(filePath);
    original = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (mode === "replace") {
        throw new AppError("NOT_FOUND", `File not found for replace: ${filePath}`);
      }
    } else {
      throw err;
    }
  }

  if (input.expected_hash !== undefined) {
    const currentHash = sha256Hex(original);
    if (currentHash !== input.expected_hash) {
      throw new AppError("HASH_MISMATCH", `File changed since last read: ${filePath}`, {
        current_hash: currentHash,
      });
    }
  }

  if (mode === "overwrite") {
    if (dryRun) {
      return `Dry-run (overwrite) ${filePath}:\n${buildCompactDiff(filePath, original, input.new_text)}`;
    }
    await atomicWriteFile(filePath, input.new_text, existingStat?.mode);
    const hash = sha256Hex(input.new_text);
    const lineCount = input.new_text.split(/\r?\n/).length;
    return `Overwrote ${filePath} (${lineCount} lines, sha256: ${hash}).`;
  }

  // mode === "replace"
  if (!input.old_text || input.old_text.length === 0) {
    throw new AppError("INVALID_INPUT", `mode="replace" requires non-empty old_text.`);
  }

  const occurrences = original.split(input.old_text).length - 1;
  if (occurrences === 0) {
    throw new AppError(
      "NOT_FOUND",
      `old_text not found in ${filePath}. Read the file first to verify exact text.`
    );
  }
  if (occurrences > 1 && !input.replace_all) {
    throw new AppError(
      "AMBIGUOUS_MATCH",
      `Found ${occurrences} occurrences of old_text in ${filePath}. Provide more context or set replace_all=true.`,
      { occurrences }
    );
  }

  // Use callback replacer to prevent `$&`, `$$`, `$'` special replacement patterns from corrupting code
  const updated = input.replace_all
    ? original.replaceAll(input.old_text, () => input.new_text)
    : original.replace(input.old_text, () => input.new_text);

  if (dryRun) {
    return `Dry-run (replace, ${occurrences} match${occurrences > 1 ? "es" : ""}) ${filePath}:\n${buildCompactDiff(filePath, original, updated)}`;
  }

  await atomicWriteFile(filePath, updated, existingStat?.mode);
  const newHash = sha256Hex(updated);
  const oldLines = original.split(/\r?\n/).length;
  const newLines = updated.split(/\r?\n/).length;
  const delta = newLines - oldLines;
  const deltaStr = delta >= 0 ? `+${delta}` : `${delta}`;
  return `Updated ${filePath} (${occurrences} replacement${occurrences > 1 ? "s" : ""}, lines: ${oldLines} -> ${newLines}, ${deltaStr}, sha256: ${newHash}).`;
}
