import crypto from "node:crypto";
import type fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { expandHome } from "../../config/loader.js";
import { AppError } from "../../errors.js";
import type { PathGuard } from "../../security/path-guard.js";

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export function isInsideGitInternalDir(resolvedPath: string): boolean {
  const segments = resolvedPath.split(path.sep);
  return segments.some((seg) => /^\.git$/i.test(seg));
}

export function isWithinDir(targetPath: string, parentDir: string): boolean {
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

export async function nearestExistingAncestor(targetPath: string): Promise<string> {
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

/**
 * Resolves a path without following a leaf symlink (for delete/rename),
 * while still validating the parent directory's realpath through PathGuard.
 */
export async function resolvePathNoFollowLeaf(
  pathGuard: PathGuard,
  inputPath: string
): Promise<string> {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new AppError("INVALID_INPUT", "Path cannot be empty.");
  }
  const expanded = expandHome(trimmed);
  const lexical = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(pathGuard.getPrimaryRoot(), expanded);
  const parentLex = path.dirname(lexical);
  const baseName = path.basename(lexical);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new AppError("INVALID_INPUT", `Invalid target file path: "${inputPath}".`);
  }
  const realParent = await pathGuard.resolve(parentLex);
  return path.join(realParent, baseName);
}

export async function computeCanonicalKey(resolvedPath: string): Promise<string> {
  const parentDir = path.dirname(resolvedPath);
  const ancestor = await nearestExistingAncestor(parentDir);
  let realAncestor = ancestor;
  try {
    realAncestor = await fsp.realpath(ancestor);
  } catch {
    // fallback
  }
  const relParent = path.relative(ancestor, parentDir);
  const full = relParent
    ? path.join(realAncestor, relParent, path.basename(resolvedPath))
    : path.join(realAncestor, path.basename(resolvedPath));
  return process.platform === "win32" || process.platform === "darwin"
    ? full.normalize("NFC").toLowerCase()
    : full.normalize("NFC");
}

export async function isTrueCaseOnlyRename(fromPath: string, toPath: string): Promise<boolean> {
  if (fromPath === toPath) return false;
  const fromDir = path.dirname(fromPath);
  const toDir = path.dirname(toPath);
  if (
    (process.platform === "win32" || process.platform === "darwin"
      ? fromDir.normalize("NFC").toLowerCase() !== toDir.normalize("NFC").toLowerCase()
      : fromDir !== toDir)
  ) {
    return false;
  }

  const fromBase = path.basename(fromPath).normalize("NFC");
  const toBase = path.basename(toPath).normalize("NFC");
  if (fromBase.toLowerCase() !== toBase.toLowerCase()) {
    return false;
  }

  // Stat source and destination separately so single-sided ENOENT on Linux proves case-sensitive FS
  let stFrom: fs.BigIntStats | null = null;
  let stTo: fs.BigIntStats | null = null;
  try {
    stFrom = await fsp.lstat(fromPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  try {
    stTo = await fsp.lstat(toPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (stFrom && stTo) {
    return stFrom.dev === stTo.dev && stFrom.ino === stTo.ino;
  }
  if (stFrom || stTo) {
    // One exists and the other does not -> case-sensitive filesystem, distinct entries
    return false;
  }
  // Neither exists yet on disk (in-batch create + rename)
  return process.platform === "darwin" || process.platform === "win32";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
  const backoffs = [25, 50, 100];
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      await fsp.rename(fromPath, toPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV") {
        throw new AppError(
          "INVALID_INPUT",
          `Cross-device rename (EXDEV) is not supported: "${fromPath}" -> "${toPath}".`
        );
      }
      if (code && RENAME_RETRY_CODES.has(code) && attempt < backoffs.length) {
        await sleep(backoffs[attempt]!);
        continue;
      }
      throw err;
    }
  }
}

export async function executeTwoHopRename(fromPath: string, toPath: string): Promise<void> {
  const dir = path.dirname(fromPath);
  const tmpPath = path.join(dir, `${path.basename(fromPath)}.__gu_tmp_${crypto.randomUUID().slice(0, 8)}`);
  await renameWithRetry(fromPath, tmpPath);
  try {
    await renameWithRetry(tmpPath, toPath);
  } catch (err) {
    await renameWithRetry(tmpPath, fromPath).catch(() => {});
    throw err;
  }
}

export async function atomicWriteWithRetry(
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
    await renameWithRetry(tmpFile, filePath);
  } finally {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
  }
}

export async function mkdirTrackingCreated(dirPath: string): Promise<string[]> {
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
