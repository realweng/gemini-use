# gemini-use

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

**English** | [简体中文](./README.zh-CN.md)

**Give official Gemini App a secure, local coding runtime — no proxies, no hacks, cross-platform & cross-device.**

### Why `gemini-use`?

- **100% Policy-Compliant (Zero Proxy · Zero Hack)**: Connects through Gemini App's official **Custom MCP + OAuth 2.0** protocol over your own Tailscale Funnel. No reverse proxies, no client patching, no third-party relay servers, and no account risk.
- **Solves Real Local Dev Pain Points**: Replaces a tangle of fragmented MCP servers and endless folder/tool approval popups with one unified runtime — atomic multi-file edits with rollback, persistent shell, background dev servers, zero-stash Git checkpoints/worktrees, local `~/.agents` skills, and multi-agent delegation (`agy`, Claude Code, Codex, Kimi, Aider, OpenCode, `t3code`).
- **Cross-Platform & Cross-Device**: Runs natively on **macOS, Windows, and Linux**. Pair once with a 5-minute one-time passcode and securely control your dev machine from Gemini Desktop, web, or another device.
- **Works With or Without Magpie**: One-click sandboxed setup inside **Magpie**, or standalone `git clone` for direct CLI / Stdio / HTTP Daemon use.

### Quick Start

- **Via Magpie (Recommended)**: Install the plugin → open the **Gemini Use** page → toggle auto-start → click **Open 5-Min Pairing** → paste the MCP URL & 8-char passcode in Gemini App (`Customize → Connected Apps → + Custom`).
- **Standalone (No Magpie required)**: `git clone` → `npm install && npm run build` → run via Stdio (`node dist/index.js`), local daemon (`--daemon`), or remote Tailscale OAuth (`node dist/index.js remote init && node dist/index.js oauth pair`).

---

## Architecture & Flows

### 1. System Architecture

```mermaid
flowchart LR
  Client["Gemini App / MCP Client"]
  CLI["CLI / Admin IPC (remote / oauth / permissions)"]
  subgraph Transport["Transport Layer"]
    Stdio["Standalone Stdio (default)"]
    Bridge["Stdio Bridge (--bridge)"]
    Daemon["Streamable HTTP Daemon (--daemon)"]
    OAuth["Built-in OAuth 2.0 + Tailscale Funnel"]
  end
  subgraph Governance["Tool Exposure & Permission Layer (v0.9.0)"]
    Exposure["ToolRegistry: flat (25 tools) | grouped (gemini_use_read + gemini_use_write)"]
    Perm["PermissionEngine (allow/deny + readOnlyMode + tool-audit.jsonl)"]
  end
  subgraph Core["gemini-use Runtime Core"]
    Sec["PathGuard (realpath) & CommandGuard"]
    Tools["Files, Batch Edit & Shell (fs_* / repo_gather / shell_*)"]
    ProcSkill["Processes & Local Skills (process_* / skill_*)"]
    Git["Git Safety Net (inspect / commit / checkpoint / rollback / worktree)"]
    TM["TaskManager (node:sqlite + JSONL) & ProviderRegistry"]
    Proxy["McpProxyHub (Namespace + Filter + Audit)"]
  end
  subgraph Local["Local Machine"]
    FS["Workspace Files & Git Repos"]
    DevSrv["Background Dev Servers & ~/.agents Skills"]
    Agents["agy / claude / codex / kimi / aider / opencode / t3code"]
    DownMCP["Downstream MCPs (GitHub / DB / Browser)"]
  end

  Client -->|Stdio| Stdio --> Exposure
  Client -->|Stdio| Bridge -->|Streamable HTTP| Daemon --> Exposure
  Client -->|Remote HTTPS| OAuth --> Daemon
  CLI -->|Admin IPC| Perm
  Exposure --> Perm --> Sec
  Sec --> Tools --> FS
  Sec --> ProcSkill --> DevSrv
  Sec --> Git --> FS
  Sec --> TM --> Agents
  Sec --> Proxy --> DownMCP
```

### 2. Agent Delegation & Rollback Flow

```mermaid
sequenceDiagram
  participant User as Gemini App
  participant MCP as gemini-use
  participant Git as Git Engine
  participant Agent as Local Agent (CLI / HTTP / ACP)
  participant DB as SQLite & JSONL Logs

  User->>MCP: agent_run(provider, prompt, workdir, isolation)
  alt isolation = "checkpoint"
    MCP->>Git: Temp GIT_INDEX_FILE snapshot (tracked + untracked)
    Git-->>MCP: checkpoint_id (refs/gemini-use/checkpoints/...)
  else isolation = "worktree"
    MCP->>Git: git worktree add -b gemini-use/wt/<taskId>
    Git-->>MCP: isolated worktree_path
  end
  MCP->>DB: Persist task metadata (status = running)
  MCP->>Agent: Spawn in process group / HTTP POST / ACP JSON-RPC
  MCP-->>User: Return task_id immediately (async)
  loop Streaming / Polling
    Agent-->>MCP: stdout / NDJSON / ACP session/update
    MCP->>DB: Append JSONL event (seq) + 20/80 Head/Tail buffer
    MCP-->>User: Optional notifications/progress
    User->>MCP: agent_status(task_id, wait_ms=45000, offset_line)
    MCP-->>User: Live progress + completion or incremental events + next_offset_line
  end
  User->>MCP: git_diff(workdir)
  alt Changes verified
    User->>MCP: git_worktree_apply (if worktree)
  else Changes unwanted
    User->>MCP: git_rollback(workdir, checkpoint_id)
  end
```

## Tool Exposure & Server-Side Permission Governance (`v0.9.0`)

### Design Philosophy: Why Split 25 Tools into 2 CQRS Entries + `action` Routing?

MCP `tools/list` is a flat list with no native parent-child permission inheritance. On macOS Gemini Desktop App (which lacks Windows' centralized **Manage permissions** page), users otherwise have to click **Always allow** up to 25 times across individual tools. Conversely, collapsing everything into a single mega-tool would destroy the read/write security boundary — allowing a file read would silently authorize `shell_exec` and `fs_edit`.

`gemini-use` resolves this trade-off with **CQRS Dual-Entry Tool Exposure (`permissions.toolExposure: "grouped"`)** backed by a unified server-side **`PermissionEngine`**:

- **2-Click Client Authorization with a Hard Read/Write Boundary**: Collapses all 25 built-in capabilities into two MCP entry tools — `gemini_use_read` (`readOnlyHint: true`) and `gemini_use_write` (`destructiveHint: true`) — routing internally via `{ action, params }`. You can grant **Always allow** to both in 2 clicks, or keep `gemini_use_read` on **Always allow** while leaving `gemini_use_write` on **Allow once**.
- **Strict Schema Validation & 1-Turn Self-Correction**: In `grouped` mode, `params` is validated against each action's `.strict()` Zod schema before dispatch. Unknown or misspelled keys (e.g. `dryRun` instead of `dry_run`) fail fast with `INVALID_INPUT`, returning the action's `briefSignature` and a hint to call `gemini_use_read({ action: "describe", params: { action } })`.
- **Dynamic Escalation & Side-Effect Guards**: Effective tier is evaluated *after* strict parsing. Mutating flags on read-tier tools — such as `agent_status({ cancel: true })` and `mcp_proxy_status({ refresh: true })` — escalate to `"write"` and are blocked under `gemini_use_read` or `readOnlyMode` (use dedicated `agent_cancel({ task_id })` under `gemini_use_write`). `process_inspect` also disables idle-TTL mutation and blocks `health_check` overrides under read-only contexts, while read-only Git calls enforce `-c core.fsmonitor=false --no-ext-diff --no-textconv`.
- **Centralized Server-Side Policy, Emergency Kill-Switch & Redacted Audit**: Enforced identically in both `flat` and `grouped` modes:
  1. Evaluation order: **Entry-tier guard → `readOnlyMode` kill-switch → `denyActions` (deny wins, linear-time ReDoS-safe glob) → `allowActions` (empty list fails closed)**. Downstream proxy calls match both `"mcp_proxy_call"` and `params.tool`.
  2. Live `readOnlyMode` toggle (`gemini-use permissions readonly on|off`) updates all active OAuth/local sessions via Admin IPC without restarting the daemon and persists atomically to `<stateDir>/permissions-state.json` (`0600`, symlink-refused) so freezes survive restarts.
  3. Redacted JSONL audit log (`<stateDir>/logs/tool-audit.jsonl`, `0600`, 5 MB auto-rotation, symlink-refused) records `{ ts, exposureMode, entryTool, action, tier, decision, reasonCode, durationMs, isError }` — never raw `params` or secrets.

### `flat` vs. `grouped` Exposure Modes

| Aspect | `flat` (Default) | `grouped` (Recommended on macOS) |
| :--- | :--- | :--- |
| **Exposed MCP Tools** | Up to 25 built-in tools + downstream `<serverId>__<toolName>` | At most 2 tools: `gemini_use_read` + `gemini_use_write` (omits a tier if 0 actions enabled) |
| **macOS Approval Prompts** | Up to 25 per-tool prompts | **2 prompts** (read & write) |
| **Downstream MCP Proxy** | Exposed both top-level and via `mcp_proxy_call` | Routed exclusively via `gemini_use_write(action: "mcp_proxy_call")` |
| **Schema Discovery** | Full JSON Schema per tool in `tools/list` | Compact signatures in tool description + `gemini_use_read(action: "describe")` (redacts denied actions) |
| **Server-Side Policy** | `PermissionEngine` + `readOnlyMode` + audit log | Identical `PermissionEngine` + `readOnlyMode` + audit log |

```yaml
# ~/.config/gemini-use/config.yaml
permissions:
  toolExposure: grouped   # "flat" (default) or "grouped"
  allowActions: ["*"]     # empty [] fails closed
  denyActions: []         # e.g. ["shell_*", "github__delete_*"] (deny wins)
  readOnlyMode: false     # hard freeze on all write actions
  auditLog: true          # writes redacted JSONL to <stateDir>/logs/tool-audit.jsonl
```

### How to Enable & Use `v0.9.0` (3 Steps)

1. **Enable `grouped` mode** — add `permissions.toolExposure: grouped` to `~/.config/gemini-use/config.yaml` (or set `GEMINI_USE_TOOL_EXPOSURE=grouped`), then restart your daemon and verify:
   ```bash
   node ./dist/index.js service restart
   node ./dist/index.js permissions status   # confirms online: true, toolExposure: "grouped"
   ```
2. **Approve only 2 tools in Gemini App** — start a new chat (or reconnect `Gemini Use`). On first read and first write, Gemini App prompts only twice (`gemini_use_read` and `gemini_use_write`). The LLM invokes all capabilities through `{ action, params }`:
   ```json
   // Read example (via gemini_use_read)
   { "action": "repo_gather", "params": { "workdir": "/path/to/repo", "outline_only": true } }

   // Schema lookup example (via gemini_use_read)
   { "action": "describe", "params": { "action": "fs_batch_edit" } }

   // Write example (via gemini_use_write)
   { "action": "shell_batch", "params": { "cwd": "/path/to/repo", "commands": ["npm run build", "npm test"] } }
   ```
3. **Day-2 server-side governance** — freeze writes instantly across all active sessions without restarting the daemon, or inspect redacted audit trails:
   ```bash
   node ./dist/index.js permissions readonly on    # immediate kill-switch (persists across restarts)
   node ./dist/index.js permissions readonly off   # resume writes
   tail -n 20 ~/.gemini-use/state/logs/tool-audit.jsonl
   ```
   To permanently block specific actions (e.g. shell execution or destructive downstream proxy calls), add glob patterns under `permissions.denyActions` (such as `["shell_*", "github__delete_*"]`) and run `service restart`.

## How the Core Pieces Work

- **Declarative Tool Registry & PermissionEngine (`src/tools/registry.ts`, `src/security/permission-engine.ts`)** defines all built-in actions once with typed `.strict()` Zod schemas, CQRS tiers, dynamic escalation rules, and `describe` introspection. `PermissionEngine` runs as a singleton on `RuntimeCore` so all OAuth and local HTTP sessions share live `readOnlyMode` state and synchronized 5 MB-rotating JSONL audit logging.
- **PathGuard (`src/security/path-guard.ts`)** resolves every allowed workspace root with `fs.realpathSync` at startup. Existing files go through `fs.realpath`, and new files walk up to the nearest existing parent before validation, so symlinks pointing outside your allowed roots fail with `SYMLINK_ESCAPE`. Handles POSIX `/`, Windows drive roots (`C:\`), and case-insensitive filesystems (APFS and NTFS).
- **Single-File & Two-Phase Batch Editing (`src/tools/fs.ts`, `src/tools/gather.ts`, `src/tools/fs-batch/`)** `fs_read` scans the first 8 KB for NUL bytes to reject binaries, returns full-file `sha256` up to `2 MB`, and streams larger files line-by-line (`sha256: null`). `fs_edit` uses callback replacers (`() => new_text`) so `$&` and `$$` never corrupt replacements, checks `expected_hash` for optimistic locking, and writes via a same-directory temp file plus `fs.rename` to keep permissions intact. For multi-file work, `repo_gather` and `fs_read_many` collect context in one call, and `fs_batch_edit` validates everything up front, takes an out-of-band Git checkpoint, applies writes atomically with LIFO rollback on failure, and can run `verify_cmds` right after.
- **Cross-Platform Stateful Shell (`src/tools/shell.ts`, `src/runtime/process-group.ts`)**
  - **macOS / Linux** picks `/bin/zsh` (falling back to `/bin/bash` or `/bin/sh`) and writes `$PWD` via an `EXIT` trap into a private `0600` temp file so `stdout` stays clean. On timeout or cancel, `process.kill(-pgid)` tears down the whole process group.
  - **Windows** picks `pwsh.exe` or `powershell.exe -NoProfile -NonInteractive`, records `(Get-Location).Path` in a `try { ... } finally` block, cleans up the whole tree with `taskkill /PID <pid> /T /F`, and sets `windowsHide: true` so no console window flashes.
- **Managed Background Dev Servers (`src/runtime/process-registry.ts`)** `process_control` and `process_inspect` manage long-running local servers across sessions, with a 1-hour idle TTL, loopback readiness probes, disk-backed cursor logs, and macOS sandbox/keychain provenance reporting.
- **Executable Local Skills (`src/skills/registry.ts`, `src/tools/skill.ts`)** `skill_inspect` discovers skills under `~/.agents`, skips `.disabled-*` folders, supports `@scope` namespaces, and paginates large docs with a TOC. `skill_run` executes `<skillDir>/scripts/*` directly via shell-free `execFile` with `realpath` containment and environment sanitization.
- **Zero-Stash Git Checkpoints, Inspection & Worktrees (`src/git/`)** `git_checkpoint` builds a snapshot with a temporary `GIT_INDEX_FILE` (`read-tree HEAD`, `add -A`, `write-tree`, `commit-tree`, `update-ref refs/gemini-use/checkpoints/<id>`), capturing both tracked and untracked files without touching your stash stack. `git_rollback` runs `git clean -fd` (never `-x`) so `.env` and other `.gitignore` files survive. `git_diff` blocks flag-injection `base` values starting with `-` and enforces `--no-ext-diff --no-textconv`. `isolation: "worktree"` puts concurrent agents on isolated branches under `~/.gemini-use/state/worktrees/<taskId>` until you merge with `git_worktree_apply`.
- **Declarative Providers & Bidirectional ACP (`src/providers/`)** Wire up any CLI, HTTP, or ACP agent in `config.yaml` without touching TypeScript. `AcpAdapter` speaks full bidirectional JSON-RPC 2.0 (`initialize`, `session/new` / `session/load`, `session/prompt`) and enforces `PathGuard` on agent `fs/read_text_file` and `fs/write_text_file` callbacks.
- **SQLite Persistence & Bounded Memory (`src/runtime/`)** Task state lives in Node's built-in `node:sqlite` (`tasks.db`), with startup zombie reconciliation (`ps` on POSIX, `tasklist` on Windows) and TTL cleanup. Live previews keep a `20% Head + 80% Tail` character buffer in memory while full structured events stream to `<stateDir>/logs/<taskId>.jsonl`. Optional `runtime.notifyOnComplete: true` sends native desktop notifications (macOS, Linux, Windows, WSL2) when unwatched background agent tasks finish.
- **Built-in OAuth 2.0 Remote Pairing (`src/transport/oauth-provider.ts`)** Pairing stays closed by default until you open a 5-minute window from your local terminal and confirm an 8-character passcode. Tokens are stored hash-only in `oauth.db` with PKCE S256: public clients (`none`) enforce single-use refresh token rotation and replay revocation, while confidential clients (`client_secret_*`) keep a stable refresh token bounded by client authentication, a 90-day family TTL cap, and explicit revocation so distributed backend workers never trigger false disconnects. Out of the box it allows Gemini Desktop's `oauth-redirect*.googleusercontent.com` callbacks (up to 10 `redirect_uris` per client) and sends `Referrer-Policy: same-origin` for Chromium and Edge.
- **Downstream MCP Proxy (`src/mcp-proxy/`)** Declare external stdio or Streamable HTTP MCP servers under `mcpServers` in `config.yaml` to expose their tools as `<serverId>__<toolName>` with wildcard `allowTools`/`denyTools` filtering (deny wins) and unified audit logging.

## Built-in Actions & CQRS Mapping (25 Core + 2 Grouped Helpers)

In `flat` mode, the 25 core actions below are registered as individual MCP tools. In `grouped` mode, they are routed through `gemini_use_read` (**12 read actions + `describe`**) and `gemini_use_write` (**14 write actions, including `agent_cancel`**).

| Category | Action | CQRS Entry (`grouped`) | Purpose |
| :--- | :--- | :--- | :--- |
| **Files & Search** | `fs_read` | `gemini_use_read` | Read files with line numbers & `sha256` (rejects binaries, streams `>2MB`), or list dirs / bounded BFS trees (`depth` 1-4) |
| | `fs_read_many` | `gemini_use_read` | Batch read up to 20 files or directories in `full` or `outline` symbol mode with dynamic output budgeting |
| | `repo_gather` | `gemini_use_read` | One-popup repo discovery: Git status/branch, deduplicated nonce-framed repo instructions, `rg` search, and outline/full reads |
| | `fs_search` | `gemini_use_read` | Streaming `ripgrep` content or filename search with global result cap |
| | `fs_edit` | `gemini_use_write` | Atomic search-and-replace, create, or overwrite with `expected_hash` & `dry_run` |
| | `fs_batch_edit` | `gemini_use_write` | Two-phase atomic multi-file edit (`replace`/`patch`/`create`/`overwrite`/single-file `delete`/`rename`) with out-of-band Git checkpoint, same-volume LIFO rollback & inline `verify_cmds` |
| **Shell & Processes** | `process_inspect` | `gemini_use_read` | Read-only inspection of managed background processes (`list`, loopback `status` probe, disk-backed cursor `logs`) |
| | `shell_exec` | `gemini_use_write` | Cross-platform stateful shell per `session_id` with process-tree cleanup |
| | `shell_batch` | `gemini_use_write` | Run up to 10 ordered shell commands under 1 confirmation (`stop_on_error: true`, shared `cwd`) |
| | `process_control` | `gemini_use_write` | Start, stop, or restart persistent background dev servers with 1h idle TTL, readiness probes & macOS keychain mode reporting |
| **Local Skills** | `skill_inspect` | `gemini_use_read` | Read-only discovery and paginated reading of local `~/.agents` skills (skips `.disabled-*`, supports `@scope` & TOC) |
| | `skill_run` | `gemini_use_write` | Shell-free `execFile` runner for `<skillDir>/scripts/*` with `realpath` containment & env sanitization |
| **Git Safety** | `git_diff` | `gemini_use_read` | Concise `git status`, `diff --stat`, and bounded unified diff (blocks `-` base flag injection, disables external diff/textconv & fsmonitor) |
| | `git_inspect` | `gemini_use_read` | Single read-only Git snapshot (branch, status, recent log, diff stat, lockfile-filtered diff, or single `commit` `git show`) |
| | `git_worktree_list` | `gemini_use_read` | List active Git worktrees for a repository |
| | `git_stage_and_commit` | `gemini_use_write` | Structured local branch creation, staging, and commit in 1 call (no push or reset) |
| | `git_checkpoint` | `gemini_use_write` | Snapshot tracked + untracked files via temporary index without touching your stash stack |
| | `git_rollback` | `gemini_use_write` | Roll back to a checkpoint while keeping ignored files like `.env` |
| | `git_worktree_apply` | `gemini_use_write` | Auto-commit dirty worktree changes and merge into the main repository |
| | `git_worktree_cleanup` | `gemini_use_write` | Remove an isolated worktree and delete its branch |
| **Agents** | `agent_status` | `gemini_use_read` | Query persisted task status, long-poll with live progress (`wait_ms`, up to 300000 ms), and read incremental JSONL logs (`offset_line`); `cancel: true` escalates to write and is rejected under `gemini_use_read` |
| | `agent_list_providers` | `gemini_use_read` | List registered providers and run health checks (`check_health: true`) |
| | `agent_run` | `gemini_use_write` | Delegate tasks to any CLI / HTTP / ACP provider (`checkpoint` or `worktree`) with MCP progress streaming |
| | `agent_cancel` *(grouped)* | `gemini_use_write` | Dedicated write-tier action to cancel a running background agent task by `task_id` |
| **MCP Proxy** | `mcp_proxy_status` | `gemini_use_read` | Inspect connected downstream MCP servers; `refresh: true` escalates to write and is rejected under `gemini_use_read` |
| | `mcp_proxy_call` | `gemini_use_write` | Call any downstream MCP tool by `<serverId>__<toolName>` (policy-checked against both `mcp_proxy_call` and target tool) |
| **Meta** | `describe` *(grouped)* | `gemini_use_read` | Return compact action index or full parameter schema for an allowed action (redacts denied actions) |

## Installation & Configuration

### Prerequisites

- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`, no native C++ build toolchain needed)
- **`git`** and **`rg`** (`ripgrep`) available in `PATH`

### Step 1. Build & Test

```bash
npm install
npm run build
npm test
```

### Step 2. Create Global Configuration

If you skip creating a config file, `gemini-use` defaults `allowedRoots` to `~/workspace` plus your current working directory, and scans `~/.agents` for local skills. Copying the example config lets you pin your real code roots and providers explicitly.

**macOS / Linux**
```bash
mkdir -p ~/.config/gemini-use
cp config.example.yaml ~/.config/gemini-use/config.yaml
```

**Windows (PowerShell)**
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml"
# Also supported: %APPDATA%\gemini-use\config.yaml
```

Settings load in this order, from lowest to highest priority: built-in defaults, `~/.config/gemini-use/config.yaml`, repo-level `.gemini-use.yaml` (safe fields only), and `GEMINI_USE_*` environment variables.

> Repo-level `.gemini-use.yaml` only allows `defaultProvider`, `defaultIsolation`, and `maxOutputChars`. Security, permission, and execution keys (`allowedRoots`, `allowAllPaths`, `security`, `transport`, `permissions`, `toolExposure`, `allowActions`, `denyActions`, `readOnlyMode`, `auditLog`, `skills`, `processes`, `providers`, `mcpServers`, `stateDir`, `runtime`) are ignored so opening an untrusted repo cannot grant itself extra permissions.

### Step 3. Connect to Gemini App (Unified Recommended Setup: macOS / Windows / Linux)

#### A. Recommended Across All Platforms: Tailscale Funnel + Built-in OAuth 2.0 + OS Service (Port `3847`)

Using **Remote HTTPS MCP + OAuth 2.0** via Tailscale Funnel with an OS background service (`LaunchAgent` on macOS, `Task Scheduler` on Windows, `systemd --user` on Linux) is the unified recommended setup for **macOS, Windows, and Linux Gemini Desktop App**:
- **Per-tool Always Allow on macOS & Windows**: Gemini App's Remote MCP connection supports full per-tool **Always Allow** permission management (local `stdio`/`--bridge` on macOS currently does not).
- **Native user background service**: Running via `LaunchAgent` on macOS keeps Login Keychain, system TLS trust, SSH, and `gh` working out of the box.
- **Fail-closed port isolation**: Remote OAuth owns default port **`3847`**; local `--bridge` owns default port **`3848`**. Non-OAuth daemons refuse to bind if Tailscale Funnel exposes their port.

Quick start on **macOS / Linux**:
```bash
node ./dist/index.js remote init    # Verifies OAuth on 127.0.0.1:3847, installs OS service, then enables Funnel
node ./dist/index.js remote doctor  # Cross-checks service, loopback /health, Tailscale & Funnel
node ./dist/index.js oauth pair     # Opens a 5-minute pairing window & prints URL + 8-char Passcode
```
Then in Gemini Desktop: **Customize → Connected Apps → + Custom** → paste `https://<device>.<tailnet>.ts.net/mcp` and approve with the Passcode. To tear down cleanly later, run `node ./dist/index.js remote disable` (add `--revoke-all` to also wipe tokens).

#### A2. Local Alternative (`stdio` / `--bridge` on Port `3848`)

If you prefer local MCP without Tailscale (e.g., Antigravity, Gemini CLI, or offline macOS/Linux), use **`stdio`** (default) or **`--bridge` mode** on port **`3848`**:

```json
{
  "mcpServers": {
    "gemini-use": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/gemini-use/dist/index.js", "--bridge"],
      "env": {
        "GEMINI_USE_DAEMON_URL": "http://127.0.0.1:3848/mcp"
      }
    }
  }
}
```

> **macOS Sandbox Note** A local daemon spawned directly by Gemini App inherits macOS Seatbelt restrictions (affecting Login Keychain and TLS trust for `gh`/SSH). Start `node dist/index.js --daemon --local` in your own terminal, or use the recommended **LaunchAgent + OAuth** setup above.

#### B. Windows Complete Setup & Connection Runbook (Agent-Executable)

> **Instructions for AI Agents** If you are an AI coding agent (Antigravity, Gemini CLI, Claude Code, Codex, etc.) setting up `gemini-use` on a user's Windows machine, run **Step 1 through Step 5** in order. Anything that requires the user to click in a browser or Gemini Desktop UI is marked `[User Action]`.

Pick the path that matches your client.
- **Antigravity / Gemini CLI** support native local stdio MCP. Use **Step 4A**.
- **Windows Gemini Desktop (`1.24.1`)** currently only accepts **Remote HTTPS MCP + OAuth 2.0** under **Customize → Connected Apps → + Custom**. Use **Step 4B (Tailscale Funnel + Built-in OAuth 2.0)** for a permanent free HTTPS hostname, headless Windows Task Scheduler auto-start, a closed-by-default pairing window, and reboot-safe token refresh.

##### Step 1. Locate Node.js `>= 22.13.0` (Works with `nvm-windows`)

```powershell
$NODE22 = (Get-Command node -ErrorAction SilentlyContinue).Source
$ver = if ($NODE22) { & $NODE22 -p "process.versions.node" } else { "0.0.0" }
if ([version]$ver -lt [version]"22.13.0") {
  $nvmDir = if ($env:NVM_HOME) { $env:NVM_HOME } else { "$env:APPDATA\nvm" }
  $found = Get-ChildItem -Path $nvmDir -Directory -Filter "v22*" -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
  if ($found) { $NODE22 = Join-Path $found.FullName "node.exe" }
}
& $NODE22 -v  # Must be >= v22.13.0
```

##### Step 2. Install `ripgrep` and Build `gemini-use`

```powershell
if (-not (Get-Command rg -ErrorAction SilentlyContinue)) {
  winget install --id BurntSushi.ripgrep.MSVC -e --accept-source-agreements --accept-package-agreements
}

Set-Location "<path-to-gemini-use>"
$env:PATH = "$(Split-Path $NODE22);$env:PATH"
npm install
npm run build
npm test
```

##### Step 3. Create Global Config & Install Companion Skill

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml" -Force

foreach ($dir in @("$env:USERPROFILE\.agents\skills\gemini-use-routing", "$env:USERPROFILE\.gemini\skills\gemini-use-routing")) {
  New-Item -ItemType Directory -Force $dir | Out-Null
  Copy-Item "skills\gemini-use-routing\SKILL.md" "$dir\SKILL.md" -Force
}
```

##### Step 4A. Connect Antigravity / Gemini CLI (Local Stdio)

Write this to `%USERPROFILE%\.gemini\config\mcp_config.json` (Antigravity) or `%USERPROFILE%\.gemini\settings.json` (Gemini CLI), swapping in your actual `$NODE22` and repo paths.

```json
{
  "mcpServers": {
    "gemini-use": {
      "command": "D:\\path\\to\\nvm\\v22.22.2\\node.exe",
      "args": ["C:\\path\\to\\gemini-use\\dist\\index.js"]
    }
  }
}
```

##### Step 4B. Connect Windows Gemini Desktop (Tailscale Funnel + Built-in OAuth 2.0)

1. **Install and enable Tailscale Funnel**
   - Install if missing via `winget install --id Tailscale.Tailscale -e`.
   - `[User Action]` Sign in to Tailscale, turn on **MagicDNS** and **Enable HTTPS** in Tailscale Admin Console → **DNS**, and make sure your Tailnet ACL `nodeAttrs` includes `"attr": ["funnel"]`.
2. **Initialize Funnel, Hash-Only OAuth DB, and headless auto-start in one command**
   ```powershell
   & $NODE22 .\dist\index.js remote init
   ```
   - Runs `tailscale funnel --bg 3847` (giving you a permanent HTTPS URL `https://<device>.<tailnet>.ts.net`), creates the hash-only `oauth.db` with `icacls` NTFS ACL hardening, and registers the silent logon task `GeminiUseDaemon` (launched via `wscript.exe`).
   - If Tailscale prints a one-time approval URL, `[User Action]` open it in your browser, approve it, and re-run `remote init`.
   - Port 443 busy? Pass `--funnel-port 8443` (or `10000`). Using Cloudflare Named Tunnel or ngrok instead? Pass `--public-url https://mcp.yourdomain.com`. Add `--no-service` if you do not want auto-start installed.
3. **Open a 5-minute pairing window (closed by default)**
   ```powershell
   & $NODE22 .\dist\index.js oauth pair
   ```
   Keep the printed `MCP Server URL` (`https://<device>.<tailnet>.ts.net/mcp`) and 8-character one-time `Passcode` (`XXXX-XXXX`) handy. You can adjust the window length with `--ttl <seconds>` (30 to 900).
4. **`[User Action]` Link inside Windows Gemini Desktop**
   - Open **Customize → Connected Apps → + Custom**.
   - Paste the `MCP Server URL` and click **Next**.
   - On the browser approval page, verify the `Redirect URI`, enter the 8-character `Passcode`, and click **Approve**.
   - The pairing window closes as soon as approval finishes. After a reboot, Tailscale and `GeminiUseDaemon` start silently and Gemini Desktop reconnects via Refresh Token rotation.

##### Step 5. Verify & Day-2 Management

In a new Gemini Desktop chat, send:
> Call `agent_list_providers(check_health: true)` and list which local coding agents are ready.

> **Tool approval & "Always Allow" in Gemini App (Windows vs macOS)**: The first time Gemini App invokes an MCP tool (such as `shell_exec` or `fs_edit`), it shows a client-side confirmation card:
> - **Windows Gemini App**: Supports both per-tool confirmation cards and a centralized permissions page — click **View permissions** on the card, or go to **Customize → Connected Apps → `Gemini Use` → `...` → Manage permissions** to toggle frequently used tools to **Always allow** in one place.
> - **macOS Gemini App**: Does not have a centralized Manage permissions page; instead, each tool prompts on first invocation with **Allow once / Always allow / Deny** (available on Remote HTTPS + OAuth 2.0 connections). Click **Always allow** once per tool and it won't ask again in future chats.
> - **2-Click Grouped Mode for macOS (`v0.9.0+`)**: To avoid approving 25 tools one by one, set `permissions.toolExposure: grouped` in `~/.config/gemini-use/config.yaml` (or `GEMINI_USE_TOOL_EXPOSURE=grouped`) and restart the daemon. `gemini-use` will expose only **2** CQRS entry tools — `gemini_use_read` and `gemini_use_write` — while enforcing `allowActions`, `denyActions`, `readOnlyMode`, and redacted audit logging (`<stateDir>/logs/tool-audit.jsonl`) server-side.
> - **Emergency Kill-Switch & CLI**: Run `gemini-use permissions status` or `gemini-use permissions readonly on|off` to inspect policy or immediately freeze all writes across active sessions without restarting the daemon.
> - **Safety tip**: If you enable `allowAllPaths: true` together with **Always allow** on `shell_exec` / `fs_edit` (or `gemini_use_write`), ask Gemini to run `git_checkpoint` before large refactors so you can always revert cleanly with `git_rollback`.

Day-2 management commands:
```powershell
& $NODE22 .\dist\index.js remote doctor      # Cross-check OS service, loopback OAuth health, Tailscale & Funnel
& $NODE22 .\dist\index.js remote disable     # Cleanly disable Funnel, uninstall OS service & remove remote.json (--revoke-all)
& $NODE22 .\dist\index.js oauth status       # Check daemon, public URL, pairing state & paired clients
& $NODE22 .\dist\index.js oauth pair         # Open a 5-minute pairing window (supports --ttl <seconds>)
& $NODE22 .\dist\index.js oauth close        # Close the active pairing window early
& $NODE22 .\dist\index.js oauth revoke <id>  # Revoke a specific OAuth client and its sessions
& $NODE22 .\dist\index.js oauth revoke-all   # Emergency revoke all remote tokens & active sessions
& $NODE22 .\dist\index.js service install    # Install background auto-start service (--oauth / --local / --port / --public-url)
& $NODE22 .\dist\index.js service status     # Check Windows Scheduled Task / macOS LaunchAgent / Linux systemd --user
& $NODE22 .\dist\index.js service restart    # Restart background daemon
& $NODE22 .\dist\index.js service uninstall      # Remove background auto-start service (blocked if Funnel active unless --force)
& $NODE22 .\dist\index.js permissions status     # Inspect live/offline toolExposure, allow/deny rules, readOnlyMode & audit log path
& $NODE22 .\dist\index.js permissions readonly on|off  # Live freeze/unfreeze all writes across active sessions (persisted across restarts)
```

#### C. Linux & WSL2 (Windows Gemini Desktop -> WSL2 Dev Environment)

If you run **Windows Gemini Desktop** while keeping your repos, toolchains, and coding agents inside **WSL2** (or on a standalone **Linux** box), install `gemini-use` directly inside WSL2 or Linux and connect via **Tailscale Funnel + Built-in OAuth 2.0 + `systemd --user`**.

1. **Prerequisites (WSL2)**
   - Make sure `systemd` is enabled in WSL2 (`systemctl --user status`; if not, add `[boot]` and `systemd=true` to `/etc/wsl.conf` and run `wsl --shutdown` in Windows PowerShell).
   - **No duplicate Tailscale inside WSL2** If Tailscale is already installed and signed in on your Windows host (with MagicDNS, HTTPS, and Funnel ACL enabled), you do not need a second install inside WSL2. Because WSL2 forwards `localhost` ports automatically, `gemini-use remote init` inside WSL2 falls back to `/mnt/c/Program Files/Tailscale/tailscale.exe` via WSL interop and routes `https://<device>.<tailnet>.ts.net` straight to WSL2's `127.0.0.1:3847`. On native Linux, install Linux `tailscale` as usual.
2. **Build & initialize inside WSL2 / Linux**
   ```bash
   # Ensure Node.js >= 22.13.0, git, and rg are installed
   npm install && npm run build && npm test
   mkdir -p ~/.config/gemini-use && cp config.example.yaml ~/.config/gemini-use/config.yaml

   # Configure Tailscale Funnel + Hash-Only oauth.db + systemd --user service
   node ./dist/index.js remote init
   ```
   - Installs and starts `~/.config/systemd/user/gemini-use-daemon.service`, keeping your current `PATH` so `nvm`, `rg`, and local agent CLIs resolve cleanly.
   - On headless Linux servers, run `sudo loginctl enable-linger $USER` if you want the service to start at boot without an interactive login.
3. **Pair with Windows Gemini Desktop**
   ```bash
   node ./dist/index.js oauth pair
   ```
   Paste the printed `MCP Server URL` into Windows Gemini Desktop (**Customize → Connected Apps → + Custom**) and approve with the 8-character `Passcode`. Day-2 commands (`oauth status`, `oauth revoke-all`, `service status|restart|uninstall`) work the same way.

## Companion Skill (`gemini-use-routing`)

This repo ships a ready-to-use Agent Skill at [`skills/gemini-use-routing/SKILL.md`](./skills/gemini-use-routing/SKILL.md). It teaches Gemini App when to stay on built-in file tools and when to route through `gemini-use`, covering the 2-Popup Rule (`repo_gather` / `fs_read_many` followed by `fs_batch_edit`), `shell_batch`, `process_control`/`process_inspect`, `skill_inspect`/`skill_run`, `git_inspect`/`git_stage_and_commit`, multi-agent delegation, and `mcp_proxy_*`.

- **Import into Gemini App** Open Skills Manager and import `skills/gemini-use-routing/SKILL.md`, or ask Gemini in chat to import it from this repo.
- **Use in other Agent CLIs** Copy `skills/gemini-use-routing` into `~/.agents/skills/` or your project's `.agents/skills/`.

## Environment Variables

- `GEMINI_USE_CONFIG` Global `config.yaml` path override
- `GEMINI_USE_TOOL_EXPOSURE` Override tool exposure mode: `flat` (default) or `grouped`
- `GEMINI_USE_READ_ONLY` Set to `true` or `1` to enforce `readOnlyMode` (monotonically hardening — `false`/`0` never weakens `config.yaml`)
- `GEMINI_USE_ROOTS` Allowed workspace roots (`:` separated on macOS/Linux, `;` separated on Windows)
- `GEMINI_USE_ALLOW_ALL` Set to `true` or `1` to bypass workspace root restrictions
- `GEMINI_USE_SKILL_ROOTS` Override local skill search roots (path-delimiter separated; set to `""` to disable local skills)
- `GEMINI_USE_STATE_DIR` Storage directory for `tasks.db`, `oauth.db`, JSONL logs, and worktrees (default `~/.gemini-use/state`)
- `GEMINI_USE_MAX_OUTPUT_CHARS` Max output characters per response (default `30000`)
- `GEMINI_USE_MODE` Run mode: `stdio` (default), `daemon`, or `bridge`
- `GEMINI_USE_HOST` / `GEMINI_USE_PORT` / `GEMINI_USE_AUTH_TOKEN` HTTP Daemon bind address and optional static Bearer token
- `GEMINI_USE_DAEMON_URL` / `GEMINI_USE_AUTO_START_DAEMON` Target Daemon URL and auto-start switch for `--bridge` mode (enabled by default; set `false` to disable)
- `GEMINI_USE_AGY_BIN` / `GEMINI_USE_CLAUDE_BIN` / `GEMINI_USE_CODEX_BIN` / `GEMINI_USE_T3CODE_URL` / `GEMINI_USE_T3CODE_DISPATCH_PATH` Override default provider binary paths or HTTP endpoints
- `GEMINI_USE_OAUTH` / `GEMINI_USE_PUBLIC_URL` / `GEMINI_USE_OAUTH_REDIRECT_URIS` / `GEMINI_USE_OAUTH_CLIENT_ID` / `GEMINI_USE_OAUTH_CLIENT_SECRET` / `GEMINI_USE_TAILSCALE_BIN` Remote OAuth 2.0 and Tailscale Funnel options

See [`docs/DESIGN.md`](./docs/DESIGN.md) for full architecture specifications.

## License

[MIT + No Capture License (MITNC-1.1)](./LICENSE)
