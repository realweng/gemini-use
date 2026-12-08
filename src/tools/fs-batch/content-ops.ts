import crypto from "node:crypto";
import path from "node:path";
import { AppError } from "../../errors.js";
import { BINARY_SAMPLE_BYTES } from "./types.js";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function decodeStrictUtf8(buf: Buffer, filePath: string): string {
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    throw new AppError(
      "BINARY_FILE",
      `File is not valid UTF-8 text (refusing lossy decode): ${filePath}`
    );
  }
}

export function detectDominantEol(text: string): "\r\n" | "\n" {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlfCount > lfOnlyCount ? "\r\n" : "\n";
}

export function normalizeEol(text: string, targetEol: "\r\n" | "\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return targetEol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

export function buildCompactDiff(filePath: string, oldText: string, newText: string): string {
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

export function applyParsedHunks(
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
