import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AppError } from "../errors.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import { buildSafeEnv } from "../security/command-guard.js";
import { resolveGitTopLevel } from "./checkpoint.js";

const execFileAsync = promisify(execFile);

const READONLY_GIT_FLAGS = ["-c", "core.fsmonitor=false"];

export async function getGitShortStatus(workdir: string): Promise<string | null> {
  try {
    const repoRoot = await resolveGitTopLevel(workdir);
    const { stdout } = await execFileAsync("git", [...READONLY_GIT_FLAGS, "status", "--short"], {
      cwd: repoRoot,
      env: buildSafeEnv(),
      timeout: 5_000,
    });
    return stdout.trim() || "(clean working tree)";
  } catch {
    return null;
  }
}

export interface GitDiffOptions {
  workdir: string;
  base?: string;
  staged?: boolean;
  maxOutputChars?: number;
  headRatio?: number;
}

export async function getGitDiff(options: GitDiffOptions): Promise<string> {
  const repoRoot = await resolveGitTopLevel(options.workdir);
  const env = buildSafeEnv();

  const { stdout: statusOut } = await execFileAsync("git", [...READONLY_GIT_FLAGS, "status", "--short"], {
    cwd: repoRoot,
    env,
    timeout: 10_000,
  });

  if (options.base && options.base.trim().startsWith("-")) {
    throw new AppError(
      "INVALID_INPUT",
      `Invalid git base ref "${options.base}": must not start with "-".`
    );
  }

  const diffArgs = [...READONLY_GIT_FLAGS, "diff", "--no-ext-diff", "--no-textconv"];
  if (options.staged) diffArgs.push("--staged");
  if (options.base) diffArgs.push(options.base);

  const { stdout: statOut } = await execFileAsync("git", [...diffArgs, "--stat"], {
    cwd: repoRoot,
    env,
    timeout: 15_000,
  });

  const { stdout: patchOut } = await execFileAsync("git", diffArgs, {
    cwd: repoRoot,
    env,
    maxBuffer: 15 * 1024 * 1024,
    timeout: 20_000,
  });

  const buf = new BoundedOutputBuffer(options.maxOutputChars ?? 30_000, options.headRatio ?? 0.2);
  buf.append(
    [
      `Repository: ${repoRoot}`,
      `--- git status --short ---`,
      statusOut.trim() || "(clean working tree)",
      `--- git diff --stat ---`,
      statOut.trim() || "(no diff)",
      `--- diff ---`,
      patchOut.trim() || "(no diff)",
    ].join("\n")
  );
  return buf.render();
}
