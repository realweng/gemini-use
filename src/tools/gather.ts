import path from "node:path";
import { inspectGitRepo } from "../git/ops.js";
import { BoundedOutputBuffer } from "../runtime/log-stream.js";
import type { PathGuard } from "../security/path-guard.js";
import { handleFsReadMany } from "./fs-batch.js";
import { handleFsSearch } from "./search.js";

export interface RepoGatherContext {
  pathGuard: PathGuard;
  maxOutputChars: number;
  headRatio: number;
}

export interface RepoGatherInput {
  workdir: string;
  query?: string;
  paths?: string[];
  glob?: string;
  include_git_status?: boolean;
  outline_only?: boolean;
  max_files?: number;
}

export async function handleRepoGather(
  ctx: RepoGatherContext,
  input: RepoGatherInput
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const includeGit = input.include_git_status ?? true;
  const outlineOnly = input.outline_only ?? true;
  const maxFiles = Math.max(1, Math.min(input.max_files ?? 8, 20));
  const totalBudget = ctx.maxOutputChars;

  const sections: string[] = [];
  let usedChars = 0;

  // 1. Git orientation (optional, non-fatal if not a Git repo)
  if (includeGit) {
    try {
      const gitBudget = Math.min(4000, Math.floor(totalBudget * 0.2));
      const gitSummary = await inspectGitRepo({
        workdir,
        includeDiff: false,
        logCount: 5,
        maxOutputChars: gitBudget,
        headRatio: ctx.headRatio,
      });
      sections.push(`=== [1] Git Orientation ===\n${gitSummary}`);
      usedChars += gitSummary.length;
    } catch {
      // Not a git repo or unborn; skip silently
    }
  }

  // 2. Search matches (if query provided) and collect top candidate file paths
  const candidateFiles = new Set<string>();
  if (input.paths) {
    for (const p of input.paths) {
      candidateFiles.add(path.isAbsolute(p) ? p : path.resolve(workdir, p));
    }
  }

  if (input.query && input.query.trim()) {
    const searchBudget = Math.min(6000, Math.floor(totalBudget * 0.25));
    const searchOut = await handleFsSearch(
      { pathGuard: ctx.pathGuard, maxOutputChars: searchBudget, headRatio: ctx.headRatio },
      {
        query: input.query.trim(),
        path: workdir,
        glob: input.glob,
        max_results: 40,
      }
    );
    sections.push(`=== [2] Search ("${input.query.trim()}") ===\n${searchOut}`);
    usedChars += searchOut.length;

    // Extract file paths from rg `path:line:text` lines
    for (const line of searchOut.split(/\r?\n/)) {
      if (candidateFiles.size >= maxFiles) break;
      const m = line.match(/^(.+?):\d+:/);
      if (m && m[1]) {
        candidateFiles.add(m[1]);
      }
    }
  }

  // 3. Read top files (outline or full) using remaining budget
  const targets = Array.from(candidateFiles).slice(0, maxFiles);
  if (targets.length > 0) {
    const readBudget = Math.max(2000, totalBudget - usedChars - 256);
    const readOut = await handleFsReadMany(
      { pathGuard: ctx.pathGuard, maxOutputChars: readBudget, headRatio: ctx.headRatio },
      {
        mode: outlineOnly ? "outline" : "full",
        continue_on_error: true,
        items: targets.map((p) => ({ path: p })),
      }
    );
    sections.push(`=== [3] Files (${outlineOnly ? "outline" : "full"}) ===\n${readOut}`);
  }

  if (sections.length === 0) {
    return `repo_gather: nothing requested in ${workdir}. Provide query, paths, or include_git_status=true.`;
  }

  const outBuf = new BoundedOutputBuffer(totalBudget, ctx.headRatio);
  outBuf.append(sections.join("\n\n"));
  return outBuf.render();
}
