# gemini-use

**English** | [简体中文](./README.zh-CN.md)

**`gemini-use` is a cross-platform (macOS, Linux, Windows) unified local development MCP runtime gateway built for Gemini App** (and any MCP-compatible client).

Instead of installing half a dozen fragmented MCP servers or repeatedly authorizing folders, `gemini-use` gives Gemini App one clean, native-grade interface to inspect files, edit code atomically, run stateful shell commands, snapshot/rollback Git workspaces, delegate heavy coding loops to local Agent CLIs (`agy`, Claude Code, Codex, Kimi, Aider, OpenCode, `t3code`, etc.), and aggregate downstream MCP servers.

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

## Built-in Tools (15)

| Category | Tool | Purpose |
| :--- | :--- | :--- |
| **Files & Search** | `fs_read` | Read files with line numbers & `sha256`, or list directories |
| | `fs_edit` | Atomic search-and-replace / create / overwrite with `expected_hash` & `dry_run` |
| | `fs_search` | Streaming `ripgrep` content or filename search with global result cap |
| **Shell** | `shell_exec` | Cross-platform stateful shell per `session_id` with process-tree cleanup |
| **Git Safety** | `git_diff` | Concise `git status`, `diff --stat`, and bounded unified diff |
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

### Step 3: Connect to Gemini App

#### Via Gemini App UI ("Connect to MCP Server" → Local MCP)

| Field | Value (macOS / Linux) | Value (Windows) |
| :--- | :--- | :--- |
| **Name** | `gemini-use` | `gemini-use` |
| **Description** | Unified local dev runtime (FS, Shell, Git, Agents, MCP Proxy) | Unified local dev runtime (FS, Shell, Git, Agents, MCP Proxy) |
| **Command** | `/usr/local/bin/node /path/to/gemini-use/dist/index.js` | `node C:\path\to\gemini-use\dist\index.js` |
| **Full File Access** | **Checked** (PathGuard enforces workspace roots) | **Checked** (PathGuard enforces workspace roots) |

#### Via JSON MCP Config (Stdio vs Persistent Daemon + Bridge)

**Option A — Standalone Stdio:**
```json
{
  "mcpServers": {
    "gemini-use": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/gemini-use/dist/index.js"]
    }
  }
}
```

**Option B — Persistent Streamable HTTP Daemon + Stdio Bridge (Recommended for macOS Sandbox Escape & Multi-Session):**
1. Start the daemon once in your own terminal (`http://localhost:3847/mcp`, optional `GEMINI_USE_AUTH_TOKEN`):
   ```bash
   npm run daemon
   ```
2. Connect Gemini App via `--bridge` so tasks and shell `cwd` survive client reconnects:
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

> **macOS Sandbox Note**: When Gemini App spawns a standalone `stdio` MCP server directly, macOS Seatbelt restricts child processes from accessing Login Keychain and system TLS trust verification (even with "Full File Access" checked), which can cause tools like `gh`, SSH, or Docker to fail with `x509: OSStatus -26276` or `HTTP 401: Bad credentials`. Running `npm run daemon` in your own terminal and connecting Gemini App with `--bridge` moves execution outside Gemini App's sandbox so Keychain, system TLS, and long-running background agents all work seamlessly.

### Step 4: Verify

Open a new Gemini App chat and run:
> Call `agent_list_providers(check_health: true)` and list which local coding agents are ready.

## Companion Skill (`gemini-use-routing`)

This repository includes a ready-to-use Agent Skill at [`skills/gemini-use-routing/SKILL.md`](./skills/gemini-use-routing/SKILL.md) that teaches Gemini App when to use direct atomic tools (`fs_read` / `fs_edit` / `shell_exec`), when to delegate behind `git_checkpoint` or `isolation: "worktree"`, and when to call `mcp_proxy_*`.

- **Import into Gemini App**: Open Skills Manager and import `skills/gemini-use-routing/SKILL.md` (or ask Gemini in chat to import it from this repo).
- **Use in other Agent CLIs**: Copy `skills/gemini-use-routing` into `~/.agents/skills/` or your project's `.agents/skills/`.

## Environment Variables

- `GEMINI_USE_CONFIG`: Global `config.yaml` path override
- `GEMINI_USE_ROOTS`: Allowed workspace roots (`:` separated on macOS/Linux, `;` separated on Windows)
- `GEMINI_USE_ALLOW_ALL`: `true` / `1` to bypass workspace root restrictions
- `GEMINI_USE_STATE_DIR`: Storage directory for `tasks.db`, JSONL logs, and worktrees (default `~/.gemini-use/state`)
- `GEMINI_USE_MAX_OUTPUT_CHARS`: Max output characters per response (default `30000`)
- `GEMINI_USE_MODE`: `stdio` (default), `daemon`, or `bridge`
- `GEMINI_USE_HOST` / `GEMINI_USE_PORT` / `GEMINI_USE_AUTH_TOKEN`: HTTP Daemon bind address and optional Bearer token
- `GEMINI_USE_DAEMON_URL`: Target Daemon URL for `--bridge` mode

See [`docs/DESIGN.md`](./docs/DESIGN.md) for full architecture specifications.
