import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { AppError } from "../errors.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import { buildSafeEnv } from "../security/command-guard.js";
import { resolveGitTopLevel } from "./checkpoint.js";

const execFileAsync = promisify(execFile);

const DEFAULT_LOCKFILE_EXCLUDES = [
  ":(exclude)*package-lock.json",
  ":(exclude)*pnpm-lock.yaml",
  ":(exclude)*yarn.lock",
  ":(exclude)*Cargo.lock",
  ":(exclude)*go.sum",
];

const READONLY_GIT_FLAGS = ["-c", "core.fsmonitor=false"];

async function runGit(
  cwd: string,
  args: string[],
  timeout = 15_000,
  readOnly = false
): Promise<{ stdout: string; stderr: string }> {
  try {
    const finalArgs = readOnly ? [...READONLY_GIT_FLAGS, ...args] : args;
    const { stdout, stderr } = await execFileAsync("git", finalArgs, {
      cwd,
      env: buildSafeEnv(),
      maxBuffer: 15 * 1024 * 1024,
      timeout,
    });
    return { stdout, stderr };
  } catch (err) {
    const execErr = err as { stderr?: string; message?: string };
    throw new Error(execErr.stderr?.trim() || execErr.message || String(err));
  }
}

function runReadOnlyGit(
  cwd: string,
  args: string[],
  timeout = 15_000
): Promise<{ stdout: string; stderr: string }> {
  return runGit(cwd, args, timeout, true);
}

function assertSafeGitArg(value: string, label: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AppError("INVALID_INPUT", `${label} must not be empty.`);
  }
  if (trimmed.startsWith("-")) {
    throw new AppError("INVALID_INPUT", `${label} must not start with "-": "${value}"`);
  }
  if (trimmed.startsWith(":")) {
    throw new AppError("INVALID_INPUT", `${label} must not start with ":" pathspec magic: "${value}"`);
  }
}

function resolveRepoRelativePath(workdir: string, repoRoot: string, rawPath: string): string {
  assertSafeGitArg(rawPath, "paths entry");
  let realWorkdir = workdir;
  try {
    realWorkdir = fs.realpathSync(workdir);
  } catch {
    // keep original workdir if realpath fails
  }
  const abs = path.resolve(realWorkdir, rawPath.trim());
  const rel = path.relative(repoRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new AppError(
      "INVALID_INPUT",
      `Path "${rawPath}" resolves outside repository root (${repoRoot}).`
    );
  }
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

export interface GitInspectOptions {
  workdir: string;
  includeDiff?: boolean;
  staged?: boolean;
  base?: string;
  commit?: string;
  logCount?: number;
  paths?: string[];
  excludeLockfiles?: boolean;
  maxOutputChars?: number;
  headRatio?: number;
}

export async function inspectGitRepo(options: GitInspectOptions): Promise<string> {
  const repoRoot = await resolveGitTopLevel(options.workdir);
  const includeDiff = options.includeDiff ?? true;
  const staged = options.staged ?? false;
  const excludeLockfiles = options.excludeLockfiles ?? true;
  const logCount = Math.max(0, Math.min(options.logCount ?? 5, 30));

  if (options.commit && (staged || options.base)) {
    throw new AppError(
      "INVALID_INPUT",
      "commit cannot be combined with staged=true or base; specify one mode."
    );
  }

  if (staged && options.base) {
    throw new AppError(
      "INVALID_INPUT",
      "staged=true and base cannot be combined; specify one or the other."
    );
  }

  const userPaths: string[] = [];
  if (options.paths) {
    for (const p of options.paths) {
      userPaths.push(resolveRepoRelativePath(options.workdir, repoRoot, p));
    }
  }

  // Single-commit inspection mode (git show)
  if (options.commit) {
    assertSafeGitArg(options.commit, "commit");
    const rawRef = options.commit.trim();
    if (rawRef.includes("..")) {
      throw new AppError(
        "INVALID_INPUT",
        `Commit range syntax ("..") is not allowed in commit: "${options.commit}".`
      );
    }
    let resolvedSha: string;
    try {
      const { stdout } = await runReadOnlyGit(repoRoot, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${rawRef}^{commit}`,
      ]);
      resolvedSha = stdout.trim();
      if (!/^[0-9a-f]{40,64}$/i.test(resolvedSha)) {
        throw new Error("unexpected sha");
      }
    } catch {
      throw new AppError("INVALID_INPUT", `Invalid Git commit revision: "${options.commit}"`);
    }

    const pathspecArgs: string[] = ["--"];
    if (userPaths.length > 0) {
      pathspecArgs.push(...userPaths);
    } else {
      pathspecArgs.push(".");
      if (excludeLockfiles) {
        pathspecArgs.push(...DEFAULT_LOCKFILE_EXCLUDES);
      }
    }

    const showArgs = [
      "show",
      "--no-color",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "--stat",
      ...(includeDiff ? ["--patch"] : []),
      "-m",
      "--first-parent",
      "--end-of-options",
      resolvedSha,
      ...pathspecArgs,
    ];
    const { stdout: showRaw } = await runReadOnlyGit(repoRoot, showArgs, 20_000);
    const commitCap = Math.min(options.maxOutputChars ?? 12_000, 12_000);
    const buf = new BoundedOutputBuffer(commitCap, options.headRatio ?? 0.2);
    buf.append(`Repository: ${repoRoot}\nCommit: ${resolvedSha}\n${showRaw.trim() || "(no output)"}`);
    return buf.render();
  }

  let verifiedBase: string | undefined;
  if (options.base) {
    assertSafeGitArg(options.base, "base");
    try {
      await runReadOnlyGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`]);
      verifiedBase = options.base.trim();
    } catch {
      throw new AppError("INVALID_INPUT", `Invalid Git revision for base: "${options.base}"`);
    }
  }

  // Detect branch / detached HEAD / unborn HEAD
  let hasHead = true;
  let branchLabel = "";
  try {
    const { stdout } = await runReadOnlyGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
    branchLabel = stdout.trim();
    try {
      await runReadOnlyGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      hasHead = false;
      branchLabel = `${branchLabel} (unborn — no commits yet)`;
    }
  } catch {
    try {
      const { stdout } = await runReadOnlyGit(repoRoot, ["rev-parse", "--short", "HEAD"]);
      branchLabel = `HEAD (detached at ${stdout.trim()})`;
    } catch {
      hasHead = false;
      branchLabel = "(unborn — no commits yet)";
    }
  }

  // Status (bounded to 200 lines)
  const { stdout: statusRaw } = await runReadOnlyGit(repoRoot, ["status", "--short"]);
  const statusLines = statusRaw.trim() ? statusRaw.trim().split(/\r?\n/) : [];
  const statusOut =
    statusLines.length === 0
      ? "(clean working tree)"
      : statusLines.length > 200
        ? `${statusLines.slice(0, 200).join("\n")}\n... (${statusLines.length - 200} more status lines truncated)`
        : statusLines.join("\n");

  // Recent log
  let logOut = "(skipped)";
  if (logCount > 0) {
    if (!hasHead) {
      logOut = "(no commits yet)";
    } else {
      const { stdout } = await runReadOnlyGit(repoRoot, ["log", "-n", String(logCount), "--oneline", "--"]);
      logOut = stdout.trim() || "(no commits yet)";
    }
  }

  const pathspecArgs: string[] = ["--"];
  if (userPaths.length > 0) {
    pathspecArgs.push(...userPaths);
  } else {
    pathspecArgs.push(".");
    if (excludeLockfiles) {
      pathspecArgs.push(...DEFAULT_LOCKFILE_EXCLUDES);
    }
  }

  const diffBaseArgs = ["diff", "--no-ext-diff", "--no-textconv"];
  if (staged) {
    diffBaseArgs.push("--staged");
  } else if (verifiedBase) {
    diffBaseArgs.push(verifiedBase);
  } else if (hasHead) {
    diffBaseArgs.push("HEAD");
  } else {
    // Unborn HEAD with staged=false: show staged initial files via --cached
    diffBaseArgs.push("--cached");
  }

  const { stdout: statRaw } = await runReadOnlyGit(repoRoot, [...diffBaseArgs, "--stat", ...pathspecArgs]);
  const statOut = statRaw.trim() || "(no diff)";

  const maxChars = options.maxOutputChars ?? 30_000;
  const headRatio = options.headRatio ?? 0.2;

  const headerParts = [
    `Repository: ${repoRoot}`,
    `Branch: ${branchLabel}`,
    `--- git status --short ---`,
    statusOut,
    `--- git log -n ${logCount} --oneline ---`,
    logOut,
    `--- git diff --stat ---`,
    statOut,
  ];
  const headerText = headerParts.join("\n");

  if (!includeDiff) {
    const buf = new BoundedOutputBuffer(maxChars, headRatio);
    buf.append(headerText);
    return buf.render();
  }

  const { stdout: patchRaw } = await runReadOnlyGit(repoRoot, [...diffBaseArgs, ...pathspecArgs], 20_000);
  const patchText = patchRaw.trim() || "(no diff)";

  const remainingForDiff = Math.max(2_000, maxChars - headerText.length - 64);
  const diffBuf = new BoundedOutputBuffer(remainingForDiff, headRatio);
  diffBuf.append(patchText);

  const finalBuf = new BoundedOutputBuffer(maxChars, headRatio);
  finalBuf.append(`${headerText}\n--- diff ---\n${diffBuf.render()}`);
  return finalBuf.render();
}

export interface GitStageAndCommitOptions {
  workdir: string;
  paths?: string[];
  all?: boolean;
  message: string;
  createBranch?: string;
}

export interface GitStageAndCommitResult {
  repo_root: string;
  branch: string;
  commit_sha: string;
  summary: string;
}

export async function gitStageAndCommit(
  options: GitStageAndCommitOptions
): Promise<GitStageAndCommitResult> {
  const repoRoot = await resolveGitTopLevel(options.workdir);
  const message = options.message.trim();
  if (!message) {
    throw new AppError("INVALID_INPUT", "Commit message must not be empty.");
  }

  const useAll = options.all === true;
  const rawPaths = (options.paths ?? []).map((p) => p.trim()).filter(Boolean);
  if (!useAll && rawPaths.length === 0) {
    throw new AppError("INVALID_INPUT", "Provide non-empty paths[] to stage, or set all=true.");
  }
  const relPaths = rawPaths.map((p) => resolveRepoRelativePath(options.workdir, repoRoot, p));

  let createdBranchName: string | null = null;
  let prevRef: string | null = null;

  if (options.createBranch) {
    const branchName = options.createBranch.trim();
    assertSafeGitArg(branchName, "create_branch");
    try {
      await runGit(repoRoot, ["check-ref-format", "--branch", branchName]);
    } catch {
      throw new AppError("INVALID_INPUT", `Invalid Git branch name: "${branchName}"`);
    }

    try {
      const { stdout } = await runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
      prevRef = stdout.trim() || null;
    } catch {
      try {
        const { stdout } = await runGit(repoRoot, ["rev-parse", "HEAD"]);
        prevRef = stdout.trim() || null;
      } catch {
        prevRef = null;
      }
    }

    await runGit(repoRoot, ["checkout", "-b", branchName]);
    createdBranchName = branchName;
  }

  try {
    if (useAll) {
      await runGit(repoRoot, ["add", "-A"]);
    } else {
      await runGit(repoRoot, ["add", "--", ...relPaths]);
    }

    const { stdout: commitOut } = await runGit(repoRoot, ["commit", "-m", message]);
    const { stdout: shaOut } = await runGit(repoRoot, ["rev-parse", "--short", "HEAD"]);
    let branch = "HEAD";
    try {
      const { stdout: brOut } = await runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
      branch = brOut.trim() || "HEAD";
    } catch {
      // detached HEAD
    }

    return {
      repo_root: repoRoot,
      branch,
      commit_sha: shaOut.trim(),
      summary: commitOut.trim(),
    };
  } catch (err) {
    if (createdBranchName && prevRef) {
      await runGit(repoRoot, ["checkout", prevRef]).catch(() => {});
      await runGit(repoRoot, ["branch", "-D", createdBranchName]).catch(() => {});
    }
    throw err;
  }
}
