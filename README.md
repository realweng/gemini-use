# gemini-use

**English** | [简体中文](./README.zh-CN.md)

**`gemini-use` is the local prosthetic body for Gemini App** — a cross-platform (macOS, Linux, Windows) MCP runtime that turns Gemini App (and any MCP-compatible client) into a standalone, full-loop local coding agent.

Instead of wiring up half a dozen fragmented MCP servers or repeatedly re-authorizing folders, `gemini-use` equips Gemini App with one unified set of local limbs: realpath-guarded file & tree inspection, two-phase atomic multi-file edits with LIFO rollback, persistent stateful shells and managed background dev servers, zero-stash Git checkpoints and parallel worktrees, executable local `~/.agents` skills, multi-agent CLI/HTTP/ACP delegation (`agy`, Claude Code, Codex, Kimi, Aider, OpenCode, `t3code`), and downstream MCP aggregation.

## Architecture & Interaction Flows

### 1. System Architecture

```mermaid
flowchart LR
  Client["Gemini App / MCP Client"]
  subgraph Transport["Transport Layer"]
    Stdio["Standalone Stdio"]
    Bridge["Stdio Bridge (--bridge)"]
    Daemon["Streamable HTTP Daemon (--daemon)"]
  end
  subgraph Core["gemini-use Runtime Core"]
    Sec["PathGuard (realpath) & CommandGuard"]
    Tools["Atomic Tools (fs_read / fs_edit / fs_search / shell_exec)"]
    Git["Git Safety Net (Checkpoint / Rollback / Worktree)"]
    TM["TaskManager (node:sqlite + JSONL + ProgressBridge)"]
    Reg["ProviderRegistry (CLI / HTTP / ACP)"]
    Proxy["McpProxyHub (Namespace + Filter + Audit)"]
  end
  subgraph Local["Local Machine"]
    FS["Workspace Files & Git Repos"]
    Agents["agy / claude / codex / kimi / opencode / t3code"]
    DownMCP["Downstream MCPs (GitHub / DB / Browser)"]
  end

  Client -->|Stdio| Stdio --> Sec
  Client -->|Stdio| Bridge -->|Streamable HTTP| Daemon --> Sec
  Sec --> Tools --> FS
  Sec --> Git --> FS
  Sec --> TM --> Reg --> Agents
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
    MCP->>DB: Append JSONL event (seq) + Head/Tail buffer
    MCP-->>User: Optional notifications/progress
    User->>MCP: agent_status(task_id, offset_line)
    MCP-->>User: Incremental events + next_offset_line
  end
  User->>MCP: git_diff(workdir)
  alt Changes verified
    User->>MCP: git_worktree_apply (if worktree)
  else Changes unwanted
    User->>MCP: git_rollback(workdir, checkpoint_id)
  end
```

## How Core Mechanisms Work

- **PathGuard (`src/security/path-guard.ts`)**: Normalizes all allowed workspace roots with `fs.realpathSync` at startup, resolves existing paths via `fs.realpath`, and walks up to the nearest existing ancestor for new files. Any symlink escaping allowed roots raises `SYMLINK_ESCAPE`. Supports POSIX `/` and Windows drive roots (`C:\`) as well as case-insensitive filesystems (APFS / NTFS).
- **Atomic File Editing (`src/tools/fs.ts`)**: `fs_read` checks the first 8 KB for NUL bytes to reject binaries, returns full-file `sha256` for files `<= 2 MB`, and streams `> 2 MB` files line-by-line (`sha256: null`). `fs_edit` uses callback replacers (`() => new_text`) to prevent `$&`/`$$` corruption, supports `expected_hash` optimistic locking and `dry_run` diff previews, and writes via same-directory temp file + `fs.rename` while preserving file permissions.
- **Cross-Platform Stateful Shell (`src/tools/shell.ts`, `src/runtime/process-group.ts`)**:
  - **macOS / Linux**: Runs `/bin/zsh` (fallback `/bin/bash`, `/bin/sh`) with an `EXIT` trap writing `$PWD` to a private out-of-band temp file (`0600`) so stdout is never polluted; kills entire process groups via `process.kill(-pgid)` on timeout.
  - **Windows**: Runs `pwsh.exe` / `powershell.exe -NoProfile -NonInteractive` with a `try { ... } finally` block writing `(Get-Location).Path` to the temp file; kills entire process trees via `taskkill /PID <pid> /T /F` with `windowsHide: true`.
- **Zero-Stash Git Checkpoints & Worktrees (`src/git/`)**: `git_checkpoint` uses a temporary `GIT_INDEX_FILE` (`read-tree HEAD` → `add -A` → `write-tree` → `commit-tree` → `update-ref refs/gemini-use/checkpoints/<id>`) so both tracked and untracked files are captured without touching your stash stack. `git_rollback` uses `git clean -fd` (never `-x`) so `.env` and `.gitignore` files are preserved. `isolation: "worktree"` runs concurrent agents in isolated branches under `~/.gemini-use/state/worktrees/<taskId>`.
- **Declarative Providers & Bidirectional ACP (`src/providers/`)**: Add any CLI, HTTP, or ACP agent in `config.yaml` with zero code changes. `AcpAdapter` speaks full bidirectional JSON-RPC 2.0 (`initialize` → `session/new` / `session/load` → `session/prompt`), enforcing `PathGuard` on agent `fs/read_text_file` & `fs/write_text_file` callbacks.
- **Persistence & Bounded Memory (`src/runtime/`)**: Uses Node's built-in `node:sqlite` (`tasks.db`) with startup zombie reconciliation (`ps` on POSIX, `tasklist` on Windows) and TTL cleanup. Live previews use a `20% Head + 80% Tail` character buffer while full structured events stream to `<stateDir>/logs/<taskId>.jsonl`.
- **Downstream MCP Proxy (`src/mcp-proxy/`)**: Connects external stdio or Streamable HTTP MCP servers declared under `mcpServers`, exposing tools as `<serverId>__<toolName>` with wildcard `allowTools`/`denyTools` (deny wins) and audit logging.

## Built-in Tools (25)

| Category | Tool | Purpose |
| :--- | :--- | :--- |
| **Files & Search** | `fs_read` | Read files with line numbers & `sha256`, or list directories / bounded BFS trees (`depth` 1–4) |
| | `fs_read_many` | Batch read up to 20 files/dirs (`full` or `outline` symbols) with dynamic output budgeting |
| | `repo_gather` | One-popup discovery: Git status/branch + untrusted-framed repo instructions + `rg` search + outline/full reads |
| | `fs_edit` | Atomic search-and-replace / create / overwrite with `expected_hash` & `dry_run` |
| | `fs_batch_edit` | Two-phase atomic multi-file edit (`replace`/`patch`/`create`/`overwrite`/single-file `delete`/`rename`) with out-of-band checkpoint, same-volume LIFO rollback & inline `verify_cmds` |
| | `fs_search` | Streaming `ripgrep` content or filename search with global result cap |
| **Shell & Processes** | `shell_exec` | Cross-platform stateful shell per `session_id` with process-tree cleanup |
| | `shell_batch` | Run up to 10 ordered shell commands under 1 confirmation (`stop_on_error: true`) |
| | `process_inspect` | Read-only inspection of managed background processes (`list`/`status`/disk-backed cursor `logs` + loopback probe) |
| | `process_control` | Start, stop, or restart persistent background dev servers with 1h idle TTL & readiness probes |
| **Local Skills** | `skill_inspect` | Read-only discovery & paginated reading of local `~/.agents` skills (skips `.disabled-*`, supports `@scope` & TOC) |
| | `skill_run` | Shell-free `execFile` runner for `<skillDir>/scripts/*` with `realpath` containment & env sanitization |
| **Git Safety** | `git_diff` | Concise `git status`, `diff --stat`, and bounded unified diff |
| | `git_inspect` | Single read-only Git snapshot (branch, status, recent log, diff stat, lockfile-filtered diff, or single `commit` `git show`) |
| | `git_stage_and_commit` | Structured local branch creation, staging, and commit in 1 call (no push/reset) |
| | `git_checkpoint` | Snapshot tracked + untracked files via temporary index (no stash pollution) |
| | `git_rollback` | Roll back to a checkpoint while keeping ignored files like `.env` |
| | `git_worktree_list` | List active Git worktrees for a repository |
| | `git_worktree_apply` | Auto-commit dirty worktree changes and merge into the main repository |
| | `git_worktree_cleanup` | Remove an isolated worktree and delete its branch |
| **Agents** | `agent_run` | Delegate tasks to any CLI / HTTP / ACP provider (`checkpoint` or `worktree`) |
| | `agent_status` | Query persisted task status, incremental JSONL logs (`offset_line`), or cancel |
| | `agent_list_providers` | List registered providers and run health checks (`check_health: true`) |
| **MCP Proxy** | `mcp_proxy_status` | Inspect or refresh (`refresh: true`) connected downstream MCP servers |
| | `mcp_proxy_call` | Call any downstream MCP tool by `<serverId>__<toolName>` |

## Installation & Configuration

### Prerequisites

- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`, zero native C++ compilation)
- **`git`** and **`rg`** (`ripgrep`) installed in `PATH`

### Step 1: Build & Test

```bash
npm install
npm run build
npm test
```

### Step 2: Create Global Configuration

**macOS / Linux:**
```bash
mkdir -p ~/.config/gemini-use
cp config.example.yaml ~/.config/gemini-use/config.yaml
```

**Windows (PowerShell):**
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml"
# Also supported: %APPDATA%\gemini-use\config.yaml
```

Config precedence (lowest → highest):
`Built-in defaults < ~/.config/gemini-use/config.yaml < <repo>/.gemini-use.yaml (safe fields only) < GEMINI_USE_* env vars`

> Security note: Repo-level `.gemini-use.yaml` only allows `defaultProvider`, `defaultIsolation`, and `maxOutputChars`. Security/provider overrides (`allowedRoots`, `providers`, `mcpServers`) are strictly rejected to prevent RCE from untrusted repositories.

### Step 3: Connect to Gemini App (macOS / Linux & Windows)

#### A. macOS / Linux (Native Local MCP — No Tailscale Required)

macOS Gemini App natively supports local MCP. Use **`--bridge` mode** (`v0.4.2+` automatically probes `/health` and spawns/reuses a background local daemon across sessions):

```json
{
  "mcpServers": {
    "gemini-use": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/gemini-use/dist/index.js", "--bridge"],
      "env": {
        "GEMINI_USE_DAEMON_URL": "http://localhost:3847/mcp"
      }
    }
  }
}
```

> **macOS Sandbox Note**: Child processes spawned directly by Gemini App inherit macOS Seatbelt restrictions (blocking Login Keychain and system TLS trust verification for tools like `gh` or SSH). Whenever you need unsandboxed execution, run `npm run daemon` in your own terminal—Gemini App's `--bridge` will automatically detect and reuse that terminal-hosted daemon.

#### B. Windows Complete Setup & Connection Runbook (Agent-Executable)

> **Instructions for AI Agents**: If you are an AI coding agent (Antigravity, Gemini CLI, Claude Code, Codex, etc.) setting up `gemini-use` on a user's Windows machine, execute **Step 1 → Step 5** in order. Steps requiring manual clicks in a browser or Gemini Desktop UI are explicitly tagged `[User Action]`.

**Background**:
- **Antigravity / Gemini CLI**: Support native local stdio MCP — use **Step 4A**.
- **Windows Gemini Desktop (`1.24.1`)**: Currently only supports **Remote HTTPS MCP + OAuth 2.0** under **Customize → Connected Apps → + Custom** (no local stdio UI yet). Use **Step 4B (Tailscale Funnel + Built-in OAuth 2.0)** for a permanent free HTTPS hostname, headless Windows Task Scheduler auto-start, closed-by-default pairing window, and reboot-resilient token refresh.

##### Step 1: Locate Node.js `>= 22.13.0` (Compatible with `nvm-windows`)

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

##### Step 2: Install `ripgrep` and Build `gemini-use`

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

##### Step 3: Create Global Config & Install Companion Skill

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml" -Force

foreach ($dir in @("$env:USERPROFILE\.agents\skills\gemini-use-routing", "$env:USERPROFILE\.gemini\skills\gemini-use-routing")) {
  New-Item -ItemType Directory -Force $dir | Out-Null
  Copy-Item "skills\gemini-use-routing\SKILL.md" "$dir\SKILL.md" -Force
}
```

##### Step 4A: Connect Antigravity / Gemini CLI (Local Stdio)

Write to `%USERPROFILE%\.gemini\config\mcp_config.json` (Antigravity) or `%USERPROFILE%\.gemini\settings.json` (Gemini CLI):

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

##### Step 4B: Connect Windows Gemini Desktop (Tailscale Funnel + Built-in OAuth 2.0)

1. **Install & Enable Tailscale Funnel**:
   - Install if missing: `winget install --id Tailscale.Tailscale -e`
   - `[User Action]` Sign in to Tailscale, enable **MagicDNS** and **Enable HTTPS** in Tailscale Admin Console → **DNS**, and ensure your Tailnet ACL `nodeAttrs` includes `"attr": ["funnel"]`.
2. **One-Command Remote Init (Funnel + Hash-Only OAuth DB + Headless Auto-Start)**:
   ```powershell
   & $NODE22 .\dist\index.js remote init
   ```
   - Runs `tailscale funnel --bg 3847` (permanent HTTPS URL `https://<device>.<tailnet>.ts.net`), initializes Hash-Only `oauth.db` with `icacls` NTFS ACL hardening, and registers the headless Windows Scheduled Task `GeminiUseDaemon` (launched silently at logon via `wscript.exe`).
   - If Tailscale outputs a one-time approval URL, `[User Action]` approve it in the browser and re-run `remote init`.
   - Port 443 busy? Use `--funnel-port 8443` (or `10000`). Using Cloudflare Named Tunnel / ngrok instead? Use `--public-url https://mcp.yourdomain.com`.
3. **Open a 5-Minute Pairing Window (Closed by Default)**:
   ```powershell
   & $NODE22 .\dist\index.js oauth pair
   ```
   Note the printed `MCP Server URL` (`https://<device>.<tailnet>.ts.net/mcp`) and one-time 8-character `Passcode` (`XXXX-XXXX`).
4. **`[User Action]` Link in Windows Gemini Desktop**:
   - Go to **Customize → Connected Apps → + Custom**
   - Paste the printed `MCP Server URL` and click **Next**
   - In the browser approval page, verify the `Redirect URI`, enter the one-time `Passcode`, and click **Approve**
   - Pairing closes automatically after approval; after Windows reboots, Tailscale and `GeminiUseDaemon` restart silently and Gemini Desktop reconnects seamlessly via Refresh Token rotation.

##### Step 5: Verify & Manage

In a new Gemini Desktop chat, send:
> Call `agent_list_providers(check_health: true)` and list which local coding agents are ready.

Day-2 management commands:
```powershell
& $NODE22 .\dist\index.js oauth status       # Check daemon, public URL, pairing state & paired clients
& $NODE22 .\dist\index.js oauth pair         # Open a 5-minute pairing window for a new client
& $NODE22 .\dist\index.js oauth close        # Close the active pairing window early
& $NODE22 .\dist\index.js oauth revoke <id>  # Revoke a specific OAuth client and its sessions
& $NODE22 .\dist\index.js oauth revoke-all   # Emergency revoke all remote tokens & active sessions
& $NODE22 .\dist\index.js service status     # Check Windows Scheduled Task / macOS LaunchAgent / Linux systemd --user
& $NODE22 .\dist\index.js service restart    # Restart background daemon
& $NODE22 .\dist\index.js service uninstall  # Remove background auto-start service
```

#### C. Linux & WSL2 (Windows Gemini Desktop -> WSL2 Dev Environment)

If you run **Windows Gemini Desktop** while keeping your repositories, toolchains, and coding agents inside **WSL2** (or on a standalone **Linux** host), install `gemini-use` directly inside WSL2 / Linux and connect via **Tailscale Funnel + Built-in OAuth 2.0 + `systemd --user`**:

1. **Prerequisites (WSL2)**:
   - Ensure `systemd` is enabled in WSL2 (`systemctl --user status`; if disabled, add `[boot]` + `systemd=true` to `/etc/wsl.conf` and run `wsl --shutdown` in Windows PowerShell).
   - **Zero-duplicate Tailscale on WSL2**: If Tailscale is already installed and signed in on the **Windows host** (with MagicDNS, HTTPS, and Funnel ACL enabled), you do **not** need a second Tailscale installation inside WSL2. Because WSL2 forwards `localhost` ports automatically, `gemini-use remote init` inside WSL2 automatically falls back to `/mnt/c/Program Files/Tailscale/tailscale.exe` via WSL interop and maps `https://<device>.<tailnet>.ts.net` straight to WSL2's `127.0.0.1:3847`. On native Linux, install Linux `tailscale` normally.
2. **Build & One-Command Remote Init inside WSL2 / Linux**:
   ```bash
   # Ensure Node.js >= 22.13.0, git, and rg are installed
   npm install && npm run build && npm test
   mkdir -p ~/.config/gemini-use && cp config.example.yaml ~/.config/gemini-use/config.yaml

   # Configure Tailscale Funnel + Hash-Only oauth.db + systemd --user service
   node ./dist/index.js remote init
   ```
   - Automatically installs and starts `~/.config/systemd/user/gemini-use-daemon.service` (preserving your current `PATH` so `nvm`, `rg`, and agent CLIs resolve cleanly).
   - On headless Linux servers, optionally run `sudo loginctl enable-linger $USER` so the user service starts at boot.
3. **Pair with Windows Gemini Desktop**:
   ```bash
   node ./dist/index.js oauth pair
   ```
   Paste the printed `MCP Server URL` into Windows Gemini Desktop (**Customize → Connected Apps → + Custom**) and approve with the 8-character `Passcode`. Manage day-2 operations with `oauth status`, `oauth revoke-all`, and `service status|restart|uninstall`.

## Companion Skill (`gemini-use-routing`)

This repository includes a ready-to-use Agent Skill at [`skills/gemini-use-routing/SKILL.md`](./skills/gemini-use-routing/SKILL.md) that teaches Gemini App when to use built-in file tools vs `gemini-use` (cross-repo access, unsandboxed shell, Git checkpoints/worktrees, multi-agent delegation, and `mcp_proxy_*`).

- **Import into Gemini App**: Open Skills Manager and import `skills/gemini-use-routing/SKILL.md` (or ask Gemini in chat to import it from this repo).
- **Use in other Agent CLIs**: Copy `skills/gemini-use-routing` into `~/.agents/skills/` or your project's `.agents/skills/`.

## Environment Variables

- `GEMINI_USE_CONFIG`: Global `config.yaml` path override
- `GEMINI_USE_ROOTS`: Allowed workspace roots (`:` separated on macOS/Linux, `;` separated on Windows)
- `GEMINI_USE_ALLOW_ALL`: `true` / `1` to bypass workspace root restrictions
- `GEMINI_USE_STATE_DIR`: Storage directory for `tasks.db`, `oauth.db`, JSONL logs, and worktrees (default `~/.gemini-use/state`)
- `GEMINI_USE_MAX_OUTPUT_CHARS`: Max output characters per response (default `30000`)
- `GEMINI_USE_MODE`: `stdio` (default), `daemon`, or `bridge`
- `GEMINI_USE_HOST` / `GEMINI_USE_PORT` / `GEMINI_USE_AUTH_TOKEN`: HTTP Daemon bind address and optional static Bearer token
- `GEMINI_USE_DAEMON_URL` / `GEMINI_USE_AUTO_START_DAEMON`: Target Daemon URL and auto-start switch for `--bridge` mode (enabled by default; set `false` to disable)
- `GEMINI_USE_OAUTH` / `GEMINI_USE_PUBLIC_URL` / `GEMINI_USE_OAUTH_REDIRECT_URIS` / `GEMINI_USE_OAUTH_CLIENT_ID` / `GEMINI_USE_OAUTH_CLIENT_SECRET` / `GEMINI_USE_TAILSCALE_BIN`: Remote OAuth 2.0 and Tailscale Funnel options

See [`docs/DESIGN.md`](./docs/DESIGN.md) for full architecture specifications.
