import { spawn } from "node:child_process";
import readline from "node:readline";
import { AppError } from "../errors.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import { buildSafeEnv } from "../security/command-guard.js";
import type { PathGuard } from "../security/path-guard.js";

export interface FsSearchContext {
  pathGuard: PathGuard;
  maxOutputChars: number;
  headRatio: number;
}

export interface FsSearchInput {
  query: string;
  path?: string;
  mode?: "content" | "files";
  glob?: string;
  case_sensitive?: boolean;
  max_results?: number;
  max_line_chars?: number;
}

export async function handleFsSearch(
  ctx: FsSearchContext,
  input: FsSearchInput
): Promise<string> {
  const targetDir = await ctx.pathGuard.resolve(input.path ?? ctx.pathGuard.getPrimaryRoot());
  const mode = input.mode ?? "content";
  const maxResults = Math.max(1, Math.min(input.max_results ?? 50, 300));
  const maxLineChars = Math.max(80, Math.min(input.max_line_chars ?? 500, 4000));

  const args: string[] = [];
  if (mode === "files") {
    args.push("--files");
    if (input.glob) args.push(`--glob=${input.glob}`);
    args.push("--", targetDir);
  } else {
    args.push("--line-number", "--no-heading", "--color=never");
    if (!input.case_sensitive) args.push("--smart-case");
    if (input.glob) args.push(`--glob=${input.glob}`);
    args.push("--", input.query, targetDir);
  }

  return new Promise((resolve, reject) => {
    const child = spawn("rg", args, {
      env: buildSafeEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const matches: string[] = [];
    let truncated = false;
    let killedByLimit = false;
    let stderr = "";
    const fileFilter = mode === "files" ? input.query.trim().toLowerCase() : "";

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        reject(new AppError("RG_NOT_FOUND", "ripgrep (rg) is not installed or not in PATH."));
      } else {
        reject(new AppError("INTERNAL_ERROR", `Failed to spawn rg: ${err.message}`));
      }
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line) return;
      if (mode === "files" && fileFilter && !line.toLowerCase().includes(fileFilter)) {
        return;
      }

      if (matches.length >= maxResults) {
        truncated = true;
        if (!killedByLimit) {
          killedByLimit = true;
          rl.close();
          child.kill("SIGTERM");
        }
        return;
      }

      const clipped =
        line.length > maxLineChars ? `${line.slice(0, maxLineChars)}... [line clipped]` : line;
      matches.push(clipped);
    });

    child.on("close", (code) => {
      rl.close();

      if (!killedByLimit && code === 1 && matches.length === 0) {
        resolve(`No matches for "${input.query}" in ${targetDir}.`);
        return;
      }

      if (!killedByLimit && code !== null && code >= 2) {
        reject(
          new AppError(
            "INTERNAL_ERROR",
            `rg exited with code ${code}: ${stderr.trim() || "unknown error"}`
          )
        );
        return;
      }

      if (matches.length === 0) {
        resolve(`No matches for "${input.query}" in ${targetDir}.`);
        return;
      }

      const out = new BoundedOutputBuffer(ctx.maxOutputChars, ctx.headRatio);
      const header = `Search (${mode}) in ${targetDir}: ${matches.length} matches${truncated ? " (truncated: true)" : ""}`;
      out.append(`${header}\n${matches.join("\n")}`);
      resolve(out.render());
    });
  });
}
