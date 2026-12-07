import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { expandHome } from "../config/loader.js";
import { AppError } from "../errors.js";

interface NormalizedRoot {
  raw: string;
  real: string;
  caseInsensitive: boolean;
}

function detectCaseInsensitive(dirPath: string): boolean {
  if (process.platform === "win32") return true;
  if (process.platform !== "darwin") return false;
  try {
    const base = path.basename(dirPath);
    const toggled =
      base === base.toLowerCase() ? base.toUpperCase() : base.toLowerCase();
    if (toggled === base) return true; // non-alphabetic dir on darwin defaults to APFS case-insensitive
    const candidate = path.join(path.dirname(dirPath), toggled);
    const statOrig = fs.statSync(dirPath);
    const statCand = fs.statSync(candidate);
    return statOrig.ino === statCand.ino && statOrig.dev === statCand.dev;
  } catch {
    return false;
  }
}

function normalizeForCompare(p: string, caseInsensitive: boolean): string {
  const nfc = p.normalize("NFC");
  return caseInsensitive ? nfc.toLowerCase() : nfc;
}

function isWithinRoot(target: string, root: NormalizedRoot): boolean {
  const normRoot = normalizeForCompare(root.real, root.caseInsensitive);
  const normTarget = normalizeForCompare(target, root.caseInsensitive);
  // Handles both POSIX root "/" and Windows drive roots like "C:\\"
  if (normRoot.endsWith(path.sep)) {
    return normTarget.startsWith(normRoot);
  }
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
}

export class PathGuard {
  private readonly roots: NormalizedRoot[];
  private readonly allowAllPaths: boolean;

  constructor(allowedRoots: string[], allowAllPaths = false) {
    this.allowAllPaths = allowAllPaths;
    this.roots = allowedRoots.map((root) => {
      const resolved = path.resolve(expandHome(root));
      let real = resolved;
      try {
        real = fs.realpathSync(resolved);
      } catch {
        real = resolved;
      }
      return {
        raw: resolved,
        real,
        caseInsensitive: detectCaseInsensitive(real),
      };
    });
  }

  getPrimaryRoot(): string {
    return this.roots[0]?.real ?? process.cwd();
  }

  getAllowedRoots(): string[] {
    return this.roots.map((r) => r.real);
  }

  async resolve(inputPath: string, baseDir?: string): Promise<string> {
    const trimmed = inputPath.trim();
    if (!trimmed) {
      throw new AppError("INVALID_INPUT", "Path cannot be empty.");
    }

    const expanded = expandHome(trimmed);
    const lexical = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(baseDir ?? this.getPrimaryRoot(), expanded);

    const realTarget = await this.resolveRealWithAncestorFallback(lexical);

    if (this.allowAllPaths) {
      return realTarget;
    }

    const allowed = this.roots.some((root) => isWithinRoot(realTarget, root));
    if (!allowed) {
      const lexicalInside = this.roots.some((root) => {
        const normRoot = normalizeForCompare(root.raw, root.caseInsensitive);
        const normLex = normalizeForCompare(lexical, root.caseInsensitive);
        if (normRoot === path.sep) return true;
        return normLex === normRoot || normLex.startsWith(`${normRoot}${path.sep}`);
      });

      if (lexicalInside) {
        throw new AppError(
          "SYMLINK_ESCAPE",
          `Symlink target "${realTarget}" escapes allowed workspace roots (${this.getAllowedRoots().join(", ")}).`
        );
      }

      throw new AppError(
        "PATH_OUTSIDE_ROOT",
        `Path "${realTarget}" is outside allowed workspace roots (${this.getAllowedRoots().join(", ")}).`
      );
    }

    return realTarget;
  }

  private async resolveRealWithAncestorFallback(lexicalPath: string): Promise<string> {
    try {
      return await fsp.realpath(lexicalPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
    }

    // Walk up until we find an existing ancestor, resolve its realpath, then re-append tail segments
    const tail: string[] = [];
    let current = lexicalPath;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return lexicalPath;
      }
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = await fsp.realpath(current);
        return path.join(realAncestor, ...tail);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw err;
        }
      }
    }
  }
}
