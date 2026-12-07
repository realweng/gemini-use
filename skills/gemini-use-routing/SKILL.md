---
name: gemini-use-routing
description: Route local software development tasks through gemini-use by choosing between direct atomic tools (fs_read, fs_edit, fs_search, shell_exec), checkpoint-isolated delegation (git_checkpoint, agent_run, git_rollback), parallel worktree delegation (isolation worktree, git_worktree_list, git_worktree_apply, git_worktree_cleanup), and downstream MCP proxy tools (mcp_proxy_status, mcp_proxy_call). Use whenever reading, searching, editing, testing, debugging, or refactoring code in a local repository with gemini-use connected.
---
# Gemini Use Routing

Choose the fastest, safest execution path in `gemini-use`: handle small, well-scoped inspections and edits directly with atomic tools, use `checkpoint` isolation for single sequential agent tasks, use `worktree` isolation when running parallel or speculative agent tasks in the same repository, and use `mcp_proxy_*` for aggregated downstream MCP tools.

## When to Use

- Working on any local codebase (macOS, Linux, or Windows) where `gemini-use` tools are available.
- Deciding whether to edit files directly in Gemini App or delegate execution to `agy`, `claude`, `codex`, `kimi`, `opencode` (ACP), `aider`, or `t3code`.
- Running multiple coding agents concurrently in the same Git repository without file conflicts.
- Calling external MCP servers aggregated behind `gemini-use`.

## Decision Rule

Pick the lightest path that avoids unnecessary cloud round-trips while keeping changes reversible and conflict-free:

| Task Scope | Route | Why |
| :--- | :--- | :--- |
| Inspect code, trace symbols, read logs, check diff | Direct (`fs_search`, `fs_read`, `git_diff`) | Read-only and immediate; zero sub-agent startup overhead. |
| Single-file or 2-3 small targeted edits, quick test/build command | Direct (`fs_read` -> `fs_edit` -> `shell_exec`) | Keeps full context in Gemini App with 1-2 tool turns. |
| Single multi-file refactor or iterative compile/test/fix loop | Delegate with `isolation: "checkpoint"` (`agent_run` -> `agent_status` -> `git_diff`) | Runs fast locally in the main working tree with instant `git_rollback` safety. |
| Parallel agent tasks in the same repo, or high-risk / speculative experiments | Delegate with `isolation: "worktree"` (`agent_run` -> `agent_status` -> `git_worktree_apply` or `git_worktree_cleanup`) | Isolates each agent on its own `gemini-use/wt/<taskId>` branch and directory so concurrent writes never collide. |
| External services (GitHub, DB, Browser) mounted behind `gemini-use` | Proxy (`mcp_proxy_status` -> `<serverId>__<toolName>` or `mcp_proxy_call`) | Reuses one centralized downstream MCP connection with wildcard filtering and audit logging. |

## Steps

### Path A: Direct Atomic Execution

1. Locate files and lines with `fs_search` before opening files.
2. Read the exact target range with `fs_read` and note the returned `sha256`.
3. Apply minimal edits with `fs_edit`, passing `expected_hash` to prevent silent overwrites. Use `dry_run: true` first on sensitive configs or scripts.
4. Verify with `shell_exec` (reuse `session_id` per repo to preserve `cwd`) and inspect `git_diff`.

### Path B: Single Agent Delegation (`checkpoint`)

1. If unsure which local agents are available, call `agent_list_providers(check_health: true)` first.
2. Keep `isolation: "checkpoint"` (the default) on `agent_run` so `gemini-use` captures both tracked and untracked files without touching the user's stash stack. Use `isolation: "none"` only for non-Git folders or read-only analysis.
3. Call `agent_run` with `async: true` and a self-contained prompt (explicit file paths, constraints, and verification command).
4. Poll progress incrementally with `agent_status(task_id, offset_line)` instead of dumping full logs every turn.
5. After completion, inspect changes with `git_diff`. If the agent broke the working tree or went off-spec, immediately restore with `git_rollback(workdir, checkpoint_id)`.

### Path C: Parallel or Speculative Delegation (`worktree`)

1. Call `agent_run` with `isolation: "worktree"` and `async: true` for each independent task.
2. Track each task with `agent_status(task_id, offset_line)` and inspect its isolated changes using `git_diff(workdir: <worktree_path>)`.
3. Once verified, merge cleanly into the main repo with `git_worktree_apply(workdir, target: <task_id>, cleanup: true)`.
4. For abandoned worktrees, clean up with `git_worktree_cleanup(workdir, target: <task_id>, delete_branch: true)`. Use `git_worktree_list(workdir)` to audit active worktrees.

## Gotchas

- Always verify the worktree diff before calling `git_worktree_apply`, because it auto-commits dirty files in the worktree and merges into the main repo's current branch.
- Avoid calling `fs_edit` without reading first: `expected_hash` mismatches return `HASH_MISMATCH` with `current_hash`, signaling you must re-read before retrying.
- For files larger than 2 MB, `fs_read` streams and returns `sha256: null`; omit `expected_hash` or narrow the edit.
- Prefer `git_checkpoint` + `git_rollback` over destructive `git reset --hard` or `git clean -fdx` in `shell_exec`, because `git_rollback` preserves `.gitignore` files such as `.env`.
- If running `gemini-use` in standalone stdio mode and `shell_exec` loses `cwd` across turns (when the host restarts stdio), pass explicit `cwd` or switch to persistent Daemon + `--bridge` mode.
