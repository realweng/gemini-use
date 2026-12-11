---
name: gemini-use-routing
description: Route local software development tasks between Gemini App native file tools and gemini-use MCP tools (unsandboxed shell_exec, cross-repo fs_*, git_checkpoint/git_rollback, parallel git_worktree_*, multi-agent agent_run, and mcp_proxy_*). Use whenever reading, searching, editing, testing, debugging, or refactoring code in a local repository with gemini-use connected.
---
# Gemini Use Routing

Choose the fastest, lowest-friction execution path for local coding in Gemini App: prefer Gemini App's built-in file tools inside already-connected folders to avoid unnecessary MCP approval prompts, and use `gemini-use` for unsandboxed shell commands, cross-repo access, Git safety nets, parallel worktrees, multi-agent delegation, and downstream MCP tools.

## When to Use

- Working on any local codebase (macOS, Linux, or Windows) where `gemini-use` is connected.
- Deciding between Gemini App native file tools, `gemini-use` atomic tools, or delegating to `agy`, `claude`, `codex`, `kimi`, `opencode` (ACP), `aider`, or `t3code`.
- Running commands that require host Keychain, TLS, SSH, `gh`, Docker, or network access outside Gemini App's sandbox.
- Running multiple coding agents concurrently in the same Git repository without file conflicts.

## Decision Rule

Pick the lightest path with minimal confirmation prompts while keeping changes reversible and conflict-free:

| Task Scope | Route | Why |
| :--- | :--- | :--- |
| Inspect, search, or make small edits inside an **already-connected folder** | **Gemini App native file tools** (`view_file`, `grep_search`, `replace_file_content`, `write_to_file`) | Built-in and zero extra MCP approval prompts for routine single-repo edits. |
| Read or edit **multiple files** when native file tools are unavailable (e.g. Remote HTTPS MCP on Windows/WSL2, or unconnected repos) | **`gemini-use` batch/gather tools** (`repo_gather`, `fs_read_many`, `fs_batch_edit`) | Follow the **2-Popup Rule**: 1 discovery call (`repo_gather` / `fs_read_many` with `mode: "outline"`) + 1 atomic `fs_batch_edit` (supports `patch` hunks, out-of-band Git checkpoint, and inline `verify_cmds`). |
| Single-file read/search/edit in **unconnected repos**, cross-repo workspaces, worktree dirs, or `>2MB` streaming | **`gemini-use` FS tools** (`fs_search`, `fs_read`, `fs_edit`) | Reaches all configured `allowedRoots` without manually attaching folders per chat. |
| Routine build/test verification chain or multi-command shell sequence | **`gemini-use` `shell_batch`** (or single `shell_exec`) | Runs ordered commands (`stop_on_error: true`) with persistent `cwd` under 1 auditable confirmation. |
| Start, inspect, tail logs, or stop a long-running local dev server | **`gemini-use` `process_control`** / **`process_inspect`** | Manages persistent background services across sessions with 1h idle TTL, loopback readiness probes, and disk-backed incremental logs. |
| Discover, read, or run scripts from local `~/.agents` skills | **`gemini-use` `skill_inspect`** / **`skill_run`** | Read-only discovery/TOC pagination plus shell-free `execFile` script execution with `realpath` containment and env sanitization. |
| Read-only Git inspection (including single `commit` `git show`) or local branch + stage + commit | **`gemini-use` `git_inspect`** / **`git_stage_and_commit`** | Replaces 3–4 separate Git calls with 1 structured call; keeps remote `push` / destructive resets explicit. |
| Exploratory multi-file refactor or iterative compile/test/fix loop | **`gemini-use` `agent_run` (`isolation: "checkpoint"`)** -> `agent_status` -> `git_diff` | One approval delegates the entire edit-test-fix loop locally with Git rollback safety (note: `checkpoint` is rollback-only, not a security sandbox). |
| Parallel agent tasks in the same repo, or high-risk / speculative experiments | **`gemini-use` `agent_run` (`isolation: "worktree"`)** -> `agent_status` -> `git_worktree_apply` or `git_worktree_cleanup` | Isolates each agent on its own `gemini-use/wt/<taskId>` branch and directory so concurrent writes never collide. |
| External services (GitHub, DB, Browser) mounted behind `gemini-use` | **`gemini-use` Proxy** (`mcp_proxy_status` -> `<serverId>__<toolName>` or `mcp_proxy_call`) | Reuses one centralized downstream MCP connection with wildcard filtering and audit logging. |

## Steps

### Path A: Direct Small Edits (Connected vs. Cross-Repo)

1. If the target file is inside a folder already connected to this Gemini App chat, read and edit directly with Gemini App's native file tools.
2. If the file is outside connected folders (or inside a `gemini-use` worktree), locate it with `fs_search`, read with `fs_read` (noting `sha256`), and edit with `fs_edit` passing `expected_hash`.
3. Run builds, tests, or host CLI commands (`gh`, `git`, `docker`) through `gemini-use` `shell_exec` (reuse `session_id` per repo to keep `cwd` persisted in SQLite), and review changes with `git_diff`.

### Path B: Single Agent Delegation (`checkpoint`)

1. If unsure which local agents are available, call `agent_list_providers(check_health: true)` first.
2. Keep `isolation: "checkpoint"` (the default) on `agent_run` so `gemini-use` captures both tracked and untracked files without touching the user's stash stack. Use `isolation: "none"` only for non-Git folders or read-only analysis.
3. Call `agent_run` with `async: true` and a self-contained prompt (explicit file paths, constraints, and verification command) so `task_id` is captured immediately and never lost on disconnect.
4. Immediately wait for completion with live progress using `agent_status(task_id, wait_ms: 45000)`. If it returns `wait_timed_out: true` while still `running`, chain up to 2–3 bounded `agent_status(task_id, wait_ms: 45000, offset_line: <next_offset_line>)` calls within the same turn; if still running after that budget, surface current progress and `task_id` to the user cleanly.
5. After completion, inspect changes with `git_diff`. If the agent broke the working tree or went off-spec, immediately restore with `git_rollback(workdir, checkpoint_id)`.

### Path C: Parallel or Speculative Delegation (`worktree`)

1. Call `agent_run` with `isolation: "worktree"` and `async: true` for each independent task.
2. Track each task with `agent_status(task_id, wait_ms: 45000, offset_line)` and inspect its isolated changes using `git_diff(workdir: <worktree_path>)`.
3. Once verified, merge cleanly into the main repo with `git_worktree_apply(workdir, target: <task_id>, cleanup: true)`.
4. For abandoned worktrees, clean up with `git_worktree_cleanup(workdir, target: <task_id>, delete_branch: true)`. Use `git_worktree_list(workdir)` to audit active worktrees.

## Gotchas

- Always verify the worktree diff before calling `git_worktree_apply`, because it auto-commits dirty files in the worktree and merges into the main repo's current branch.
- Avoid calling `fs_edit` without reading first: `expected_hash` mismatches return `HASH_MISMATCH` with `current_hash`, signaling you must re-read before retrying.
- For files larger than 2 MB, `fs_read` streams and returns `sha256: null`; omit `expected_hash` or narrow the edit.
- Prefer `git_checkpoint` + `git_rollback` over destructive `git reset --hard` or `git clean -fdx` in `shell_exec`, because `git_rollback` preserves `.gitignore` files such as `.env`.
- On macOS, run `gemini-use` in Daemon (`npm run daemon`) + `--bridge` mode whenever `shell_exec` needs Login Keychain, system TLS, `gh`, or SSH access outside Gemini App's Seatbelt sandbox.

## Grouped Tool Exposure (v0.9.0+)

When `permissions.toolExposure: "grouped"` is enabled, `gemini-use` exposes `gemini_use_read` and `gemini_use_write` instead of 25 separate tools:
- Route all read-only actions (`fs_read`, `fs_read_many`, `fs_search`, `repo_gather`, `git_inspect`, `git_diff`, `git_worktree_list`, `process_inspect`, `skill_inspect`, `agent_status`, `agent_list_providers`, `mcp_proxy_status`) through `gemini_use_read({ action, params })`.
- Route all mutating/execution actions (`fs_edit`, `fs_batch_edit`, `shell_exec`, `shell_batch`, `process_control`, `skill_run`, `git_checkpoint`, `git_rollback`, `git_stage_and_commit`, `git_worktree_apply`, `git_worktree_cleanup`, `agent_run`, `agent_cancel`, `mcp_proxy_call`) through `gemini_use_write({ action, params })`.
- Call `gemini_use_read({ action: "describe", params: { action: "<name>" } })` whenever unsure of required or optional fields.
