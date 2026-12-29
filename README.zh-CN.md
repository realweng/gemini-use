# gemini-use

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

[English](./README.md) | **简体中文**

**为官方 Gemini App 打造安全、合规的本地开发运行时 —— 0 反代、0 Hack、多平台、跨设备直连。**

### 核心亮点与解决的痛点

- **完全合规（0 反代 · 0 Hack Gemini App）**：严格基于 Gemini App 官方标准 **Custom MCP + OAuth 2.0** 协议与你自己的 Tailscale Funnel 接入，无第三方中转、无逆向注入、不违反 Google 政策。
- **告别零散 MCP 与反复授权弹窗**：将本机开发闭环收进单一运行时——原子批量改文件（失败自动回滚）、持久化终端、后台开发服务器托管、不碰 stash 的 Git 检查点/并行 Worktree、本地 `~/.agents` 技能执行，以及多 Agent 调度（`agy`、Claude Code、Codex、Kimi、Aider、OpenCode、`t3code`）。
- **多平台支持 & 跨设备使用**：原生支持 **macOS / Windows / Linux**；5 分钟一次性配对码绑定后，可在桌面端或任意其他设备上的 Gemini App 安全遥控本机开发环境。
- **双模式兼容（不依赖 Magpie）**：支持在 **Magpie** 中一键沙盒托管，也支持独立 `git clone` 直接以 Stdio / HTTP Daemon / 独立系统服务运行。

### 快速上手

- **Magpie 插件（推荐）**：安装后打开 **Gemini Use** 页面 → 开启自动启动 → 点击**开启 5 分钟配对** → 在 Gemini App（`Customize → Connected Apps → + Custom`）填入 MCP URL 与 8 位配对码即可。
- **独立部署（无需 Magpie）**：`git clone` → `npm install && npm run build` → 直接通过 Stdio（`node dist/index.js`）、本地守护进程（`--daemon`）或 Tailscale 远程模式（`node dist/index.js remote init && node dist/index.js oauth pair`）启动。

---

## 架构与交互流程

### 1. 系统架构

```mermaid
flowchart LR
  Client["Gemini App / MCP 客户端"]
  CLI["CLI / Admin IPC (remote / oauth / permissions)"]
  subgraph Transport["接入与传输层"]
    Stdio["单进程 Stdio（默认）"]
    Bridge["轻量 Stdio Bridge（--bridge）"]
    Daemon["Streamable HTTP Daemon（--daemon）"]
    OAuth["内置 OAuth 2.0 + Tailscale Funnel"]
  end
  subgraph Governance["工具暴露与权限治理层 (v0.9.0)"]
    Exposure["ToolRegistry: flat (25 工具) | grouped (gemini_use_read + gemini_use_write)"]
    Perm["PermissionEngine (allow/deny + readOnlyMode + tool-audit.jsonl)"]
  end
  subgraph Core["gemini-use 运行时核心"]
    Sec["PathGuard (realpath) & CommandGuard"]
    Tools["文件、批量编辑与终端 (fs_* / repo_gather / shell_*)"]
    ProcSkill["后台进程与本地技能 (process_* / skill_*)"]
    Git["Git 安全网 (inspect / commit / checkpoint / rollback / worktree)"]
    TM["TaskManager (node:sqlite + JSONL) & ProviderRegistry"]
    Proxy["McpProxyHub (命名空间隔离 + 过滤 + 审计)"]
  end
  subgraph Local["本机环境"]
    FS["工作区文件与 Git 仓库"]
    DevSrv["后台开发服务器 & ~/.agents 技能"]
    Agents["agy / claude / codex / kimi / aider / opencode / t3code"]
    DownMCP["下游 MCP (GitHub / DB / Browser)"]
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

### 2. Agent 委派、增量日志与回滚流程

```mermaid
sequenceDiagram
  participant User as Gemini App
  participant MCP as gemini-use
  participant Git as Git 引擎
  participant Agent as 本地 Agent (CLI / HTTP / ACP)
  participant DB as SQLite & JSONL 日志

  User->>MCP: agent_run(provider, prompt, workdir, isolation)
  alt isolation = "checkpoint"
    MCP->>Git: 临时 GIT_INDEX_FILE 捕获快照（含未跟踪文件）
    Git-->>MCP: checkpoint_id (refs/gemini-use/checkpoints/...)
  else isolation = "worktree"
    MCP->>Git: git worktree add -b gemini-use/wt/<taskId>
    Git-->>MCP: 独立隔离目录 worktree_path
  end
  MCP->>DB: 写入任务元数据 (status = running)
  MCP->>Agent: 独立进程组启动 / HTTP POST / ACP 双向会话
  MCP-->>User: 立即返回 task_id（异步执行，避免工具超时）
  loop 流式推送与增量拉取
    Agent-->>MCP: stdout / NDJSON / ACP session/update
    MCP->>DB: 追加 JSONL 事件 (seq) + 20/80 头尾缓冲
    MCP-->>User: 可选推送 notifications/progress
    User->>MCP: agent_status(task_id, wait_ms=45000, offset_line)
    MCP-->>User: 实时进度推送 + 完成结果或增量事件与 next_offset_line
  end
  User->>MCP: git_diff(workdir)
  alt 改动验收通过
    User->>MCP: git_worktree_apply（若为 worktree 模式）
  else 改动不符合预期
    User->>MCP: git_rollback(workdir, checkpoint_id)
  end
```

## 工具暴露模式与服务端权限治理（`v0.9.0`）

### 设计思想：为什么把 25 个工具拆成 2 个 CQRS 入口 + `action` 路由？

MCP 的 `tools/list` 本质上是扁平列表，协议层没有原生的「父工具授权继承」机制。在 macOS 版 Gemini 桌面端（没有 Windows 版的集中「管理权限」页）里，如果直接暴露 25 个独立工具，用户需要在日常使用中逐个点最多 25 次「始终允许」；而如果图省事把所有功能塞进**单个超级工具**，就会彻底击穿读写安全边界——一旦给读文件点了「始终允许」，`shell_exec` 和 `fs_edit` 也会被一并放行。

`v0.9.0` 采用 **CQRS 双入口分组模式（`permissions.toolExposure: "grouped"`）+ 服务端统一权限引擎（`PermissionEngine`）** 来兼顾体验与安全：

- **macOS 两键授权，同时守住读写硬边界**：将 25 个内置能力收敛为两个入口工具——`gemini_use_read`（`readOnlyHint: true`，只读）与 `gemini_use_write`（`destructiveHint: true`，写入/执行），内部通过 `{ action, params }` 路由。你可以只点 **2 次**「始终允许」搞定全部能力，也可以只给 `gemini_use_read` 始终允许，把 `gemini_use_write` 留在「允许一次」。
- **严格 Zod 校验与单轮自纠错**：在 `grouped` 模式下，每个动作的 `params` 会先经对应的 `.strict()` Zod Schema 校验再进入权限判断。遇到拼写错误（例如把 `dry_run` 写成 `dryRun`）会立刻返回 `INVALID_INPUT`、简洁参数签名 `briefSignature` 以及调用 `gemini_use_read({ action: "describe", params: { action } })` 的提示，让模型下一轮直接修正。
- **动态提权与副作用防护**：`effectiveTier` 在严格参数解析后计算。原本挂在读工具上的变更参数——例如 `agent_status({ cancel: true })` 和 `mcp_proxy_status({ refresh: true })`——会动态升级为 `"write"`，在 `gemini_use_read` 或 `readOnlyMode` 下被直接拒绝（取消任务请走写入口专用的 `agent_cancel({ task_id })`）。此外，`process_inspect` 在只读模式下禁用空闲 TTL 续期并拦截 `health_check` 覆盖，只读 Git 调用强制附加 `-c core.fsmonitor=false --no-ext-diff --no-textconv`。
- **服务端统一策略、紧急熔断与脱敏审计**：在 `flat` 和 `grouped` 两种模式下完全一致地生效：
  1. 评估顺序：**入口层级校验 → `readOnlyMode` 熔断 → `denyActions`（拒绝优先，线性时间防 ReDoS glob）→ `allowActions`（空列表 fail-closed）**。下游代理调用会同时校验 `"mcp_proxy_call"` 和目标 `params.tool`。
  2. 实时只读熔断开关（`gemini-use permissions readonly on|off`）通过 Admin IPC 跨所有活跃 OAuth/本地会话即时生效，无需重启 Daemon，并原子持久化到 `<stateDir>/permissions-state.json`（`0600` 权限、拒绝符号链接），Daemon 重启后仍保持冻结。
  3. 脱敏 JSONL 审计日志（`<stateDir>/logs/tool-audit.jsonl`，`0600` 权限、5 MB 自动轮转、拒绝符号链接）仅记录 `{ ts, exposureMode, entryTool, action, tier, decision, reasonCode, durationMs, isError }`，绝不记录原始 `params` 或密钥。

### `flat` 与 `grouped` 两种暴露模式对比

| 维度 | `flat`（默认） | `grouped`（macOS 推荐） |
| :--- | :--- | :--- |
| **暴露的 MCP 工具数** | 最多 25 个内置工具 + 下游 `<serverId>__<toolName>` | 最多 2 个：`gemini_use_read` + `gemini_use_write`（某层 0 可用动作时自动省略） |
| **macOS 首次授权弹窗** | 最多 25 次逐工具确认 | **仅 2 次**（读入口 + 写入口） |
| **下游 MCP 代理调用** | 顶层透出 + `mcp_proxy_call` | 统一收口到 `gemini_use_write(action: "mcp_proxy_call")` |
| **参数 Schema 发现** | `tools/list` 内附完整 JSON Schema | 工具描述内嵌简洁签名 + `gemini_use_read(action: "describe")`（禁用动作自动脱敏隐藏） |
| **服务端权限治理** | `PermissionEngine` + `readOnlyMode` + 审计日志 | 完全一致的 `PermissionEngine` + `readOnlyMode` + 审计日志 |

```yaml
# ~/.config/gemini-use/config.yaml
permissions:
  toolExposure: grouped   # "flat"（默认）或 "grouped"
  allowActions: ["*"]     # 空数组 [] 默认拒绝全部（fail-closed）
  denyActions: []         # 例如 ["shell_*", "github__delete_*"]（拒绝优先）
  readOnlyMode: false     # 冻结所有写操作
  auditLog: true          # 写入脱敏 JSONL 到 <stateDir>/logs/tool-audit.jsonl
```

### 新版使用方式（3 步启用与日常管理）

1. **开启 `grouped` 模式并重启 Daemon**：在 `~/.config/gemini-use/config.yaml` 中加入上方的 `permissions.toolExposure: grouped`（或设置环境变量 `GEMINI_USE_TOOL_EXPOSURE=grouped`），然后重启并确认生效：
   ```bash
   node ./dist/index.js service restart
   node ./dist/index.js permissions status   # 看到 online: true 且 toolExposure: "grouped" 即生效
   ```
2. **在 Gemini App 中两键授权并按 `action` 调用**：新开对话（或重连 `Gemini Use`），首次读和首次写各弹一次授权卡片（`gemini_use_read`、`gemini_use_write`）。此后所有能力均通过 `{ action, params }` 路由：
   ```json
   // 只读示例（走 gemini_use_read）
   { "action": "repo_gather", "params": { "workdir": "/你的仓库路径", "outline_only": true } }

   // 查询参数 Schema（走 gemini_use_read）
   { "action": "describe", "params": { "action": "fs_batch_edit" } }

   // 写入/执行示例（走 gemini_use_write）
   { "action": "shell_batch", "params": { "cwd": "/你的仓库路径", "commands": ["npm run build", "npm test"] } }
   ```
3. **日常权限控制、紧急熔断与审计日志**：即使已在客户端给 `gemini_use_write` 点了「始终允许」，依然可以随时在终端即时冻结全部写操作（无需重启 Daemon，且跨重启持久生效），或查看脱敏审计记录：
   ```bash
   node ./dist/index.js permissions readonly on    # 立即冻结所有活跃会话的写操作
   node ./dist/index.js permissions readonly off   # 恢复写操作
   tail -n 20 ~/.gemini-use/state/logs/tool-audit.jsonl
   ```
   如需永久禁用某类动作（如禁止执行 Shell 或删除类下游代理工具），在 `config.yaml` 的 `permissions.denyActions` 中填入通配符（例如 `["shell_*", "github__delete_*"]`）并执行 `service restart` 即可。

## 核心机制是怎么跑的

- **声明式工具注册表与权限引擎 (`src/tools/registry.ts`, `src/security/permission-engine.ts`)** 将全部内置动作集中声明在一套类型安全的 `.strict()` Zod 注册表中，统一维护 CQRS 读写分级、动态提权规则与 `describe` 自省能力。`PermissionEngine` 作为单例挂在 `RuntimeCore` 上，保证所有 OAuth 与本地 HTTP 会话共享实时 `readOnlyMode` 状态与 5 MB 自动轮转的脱敏审计日志。
- **路径安全守卫 (`src/security/path-guard.ts`)** 启动时会对所有白名单目录做 `fs.realpathSync`。访问已有文件时直接取实化路径，新建文件时向上回溯到最近存在的父目录做校验，任何试图借符号链接跳出白名单的操作都会直接报 `SYMLINK_ESCAPE`。同时兼容 POSIX 根目录 `/`、Windows 盘符根目录（如 `C:\`）以及 APFS 和 NTFS 的大小写不敏感特性。
- **单文件与两阶段原子批量编辑 (`src/tools/fs.ts`, `src/tools/gather.ts`, `src/tools/fs-batch/`)** `fs_read` 会抽样前 8KB 检查 `\0` 字节，遇到二进制直接拒绝；`<= 2MB` 的文件整读并返回 `sha256`，大于 `2MB` 时按行流式读到 `end_line` 就停（`sha256: null`）。`fs_edit` 用回调替换避开 `$&`、`$$` 转义陷阱，配合 `expected_hash` 防并发覆盖，落盘走同目录临时文件再 `fs.rename`。需要一次改多处时，`repo_gather` 和 `fs_read_many` 负责先把上下文摸清，`fs_batch_edit` 先做全量校验和仓外 Git 快照，再按同卷原子替换写入，中途任何一步出错就按 LIFO 逆序回滚，改完还能顺带跑 `verify_cmds`。
- **跨平台持久化终端与进程树清理 (`src/tools/shell.ts`, `src/runtime/process-group.ts`)**
  - **macOS / Linux** 依次探测 `/bin/zsh`、`/bin/bash`、`/bin/sh`，借 `EXIT` trap 把 `$PWD` 写进权限为 `0600` 的独立临时文件，这样就能跨调用记住目录，又不会弄脏命令的 `stdout`。超时或取消时用 `process.kill(-pgid)` 连同子进程一并收掉。
  - **Windows** 自动选 `pwsh.exe` 或 `powershell.exe -NoProfile -NonInteractive`，用 `try { ... } finally` 把 `(Get-Location).Path` 写进临时文件，超时时调 `taskkill /PID <pid> /T /F` 清理整棵进程树，并打开 `windowsHide: true` 防止闪黑框。
- **托管后台开发服务器 (`src/runtime/process-registry.ts`)** `process_control` 和 `process_inspect` 用来起停像 Vite、Next.js 或后端 API 这类常驻服务。进程默认带 1 小时空闲回收、环回端口就绪探活，以及落盘的增量游标日志，在 macOS 上还会回显当前 Daemon 是否处于沙箱或钥匙串受限状态。
- **可执行本地技能 (`src/skills/registry.ts`, `src/tools/skill.ts`)** `skill_inspect` 会扫描 `~/.agents` 下的本地技能，自动跳过 `.disabled-*` 目录，支持 `@scope` 命名空间与大文件目录分页读取；`skill_run` 不经过 Shell，直接用 `execFile` 运行 `<skillDir>/scripts/*`，并做 `realpath` 边界检查与敏感环境变量剥离。
- **零污染 Git 快照、审查与并行 Worktree (`src/git/`)** `git_checkpoint` 借临时 `GIT_INDEX_FILE` 依次跑 `read-tree HEAD`、`add -A`、`write-tree`、`commit-tree` 和 `update-ref refs/gemini-use/checkpoints/<id>`，把已跟踪和未跟踪的文件一起拍下来，完全不碰你自己的 stash 栈。`git_rollback` 只跑 `git clean -fd`（不加 `-x`），保留 `.env` 等被 `.gitignore` 忽略的文件。`git_diff` 拒绝以 `-` 开头的 `base` 参数并强制 `--no-ext-diff --no-textconv`，防参数注入。`isolation: "worktree"` 会把并发 Agent 放进 `~/.gemini-use/state/worktrees/<taskId>` 的独立分支里，跑完验收没问题再 `git_worktree_apply` 合回来。
- **声明式多 Agent 与双向 ACP (`src/providers/`)** 想接新的 CLI、HTTP 或 ACP Agent，改 `config.yaml` 就行，不用动代码。`AcpAdapter` 走完整的双向 JSON-RPC 2.0 会话（`initialize`、`session/new` / `session/load`、`session/prompt`），Agent 反向调用的 `fs/read_text_file` 和 `fs/write_text_file` 一样要过 `PathGuard`。
- **SQLite 持久化与有界内存 (`src/runtime/`)** 任务状态存在 Node 原生 `node:sqlite` 的 `tasks.db` 里，重启时会自动对账僵尸进程（macOS 和 Linux 查 `ps`，Windows 查 `tasklist`）并按 TTL 清理旧记录和 `.jsonl` 日志。实时输出在内存里只留 `20% 头 + 80% 尾` 防止爆内存，完整事件流落盘到 `<stateDir>/logs/<taskId>.jsonl`。开启 `runtime.notifyOnComplete: true` 后，无活跃 `wait_ms` 监听的后台任务结束时会发送原生桌面通知（支持 macOS、Linux、Windows 与 WSL2）。
- **内置 OAuth 2.0 远程配对 (`src/transport/oauth-provider.ts`)** 远程配对窗口平时默认关闭，必须在本机终端手动开 5 分钟临时窗口并核对 8 位一次性 Passcode。Token 只存哈希在 `oauth.db` 里，强制 PKCE S256，其中 Public Client（`none`）执行单次 Refresh Token 轮换与重放全族吊销，Confidential Client（`client_secret_*`）依靠客户端密钥认证、90 天家族硬上限和显式吊销保持稳定 Refresh Token，避免分布式后端并发刷新误断连；开箱兼容 Gemini Desktop 的 `oauth-redirect*.googleusercontent.com` 回调（单客户端最多 10 个 `redirect_uris`）与 Chromium / Edge 同源 `Referrer-Policy`。
- **下游 MCP 聚合网关 (`src/mcp-proxy/`)** 在 `config.yaml` 的 `mcpServers` 里配好外部 stdio 或 Streamable HTTP MCP，就会以 `<serverId>__<toolName>` 的形式挂进来，支持 `allowTools` / `denyTools` 通配符过滤（`deny` 优先）和统一审计。

## 内置动作与 CQRS 映射一览（25 个核心动作 + 2 个分组辅助动作）

在 `flat` 模式下，下方 25 个核心动作分别注册为独立 MCP 工具；在 `grouped` 模式下，全部收敛到 `gemini_use_read`（**12 个读动作 + `describe`**）和 `gemini_use_write`（**14 个写动作，含 `agent_cancel`**）。

| 分类 | 动作名 | CQRS 入口 (`grouped`) | 作用 |
| :--- | :--- | :--- | :--- |
| **文件与检索** | `fs_read` | `gemini_use_read` | 带行号与 `sha256` 读文件（拒二进制、`>2MB` 流式读）、列目录或有界 BFS 目录树（`depth` 1-4） |
| | `fs_read_many` | `gemini_use_read` | 单次批量读取最多 20 个文件或目录，支持 `full` 全文和 `outline` 符号大纲 |
| | `repo_gather` | `gemini_use_read` | 一次弹窗摸清仓库状态，聚合 Git 状态、去重且带随机 nonce 包裹的仓库指令、`rg` 搜索与大纲读取 |
| | `fs_search` | `gemini_use_read` | 流式 `ripgrep` 内容或文件名检索，带全局上限截断 |
| | `fs_edit` | `gemini_use_write` | 原子精准替换、创建或覆写，支持 `expected_hash` 乐观锁与 `dry_run` |
| | `fs_batch_edit` | `gemini_use_write` | 两阶段原子批量编辑（`replace`/`patch`/`create`/`overwrite`/单文件 `delete`/`rename`），带仓外 Git 快照、同卷 LIFO 回滚与内联 `verify_cmds` |
| **终端与进程** | `process_inspect` | `gemini_use_read` | 只读查看托管后台进程（`list`、环回探活 `status`、磁盘游标增量 `logs`） |
| | `shell_exec` | `gemini_use_write` | 跨平台按 `session_id` 保持 `cwd`，超时自动清理整棵进程树 |
| | `shell_batch` | `gemini_use_write` | 单次授权按序执行最多 10 条 Shell 命令，共享 `cwd`，默认遇错即停 |
| | `process_control` | `gemini_use_write` | 启动、停止、重启跨会话后台服务，支持 1h 空闲自动回收、环回就绪探活与 macOS 钥匙串状态回显 |
| **本地技能** | `skill_inspect` | `gemini_use_read` | 只读检索与分页读取本地 `~/.agents` 技能（跳过 `.disabled-*`、支持 `@scope` 与大文件 TOC） |
| | `skill_run` | `gemini_use_write` | 无 Shell `execFile` 执行 `<skillDir>/scripts/*` 脚本，带 `realpath` 校验与敏感环境变量剥离 |
| **Git 安全网** | `git_diff` | `gemini_use_read` | 输出 `git status`、`diff --stat` 与有界 diff（拦截 `-` 参数注入并禁用外部 diff/textconv 与 fsmonitor） |
| | `git_inspect` | `gemini_use_read` | 单次只读 Git 聚合视图（分支、status、最近 log、diff stat、过滤 lockfile 的 diff，或单提交 `commit` 详情） |
| | `git_worktree_list` | `gemini_use_read` | 列出仓库所有 Git worktree（含并行 Agent 隔离目录） |
| | `git_stage_and_commit` | `gemini_use_write` | 单次本地结构化提交（可选建分支、暂存并提交，不含 `push` 和 `reset`） |
| | `git_checkpoint` | `gemini_use_write` | 基于临时索引捕获 tracked + untracked 快照，不碰 stash 栈 |
| | `git_rollback` | `gemini_use_write` | 回滚到指定快照，保留 `.env` 等 `.gitignore` 文件 |
| | `git_worktree_apply` | `gemini_use_write` | 自动提交隔离 worktree 改动并合并回主仓库 |
| | `git_worktree_cleanup` | `gemini_use_write` | 清理隔离 worktree 并删除对应分支 |
| **Agent 委派** | `agent_status` | `gemini_use_read` | 查询持久化任务状态、带实时进度的长轮询等待（`wait_ms`，最高 300000 ms）与增量 JSONL 日志（`offset_line`）；传 `cancel: true` 会升级为写权限并在 `gemini_use_read` 中被拦截 |
| | `agent_list_providers` | `gemini_use_read` | 列出已注册 Provider 能力并支持健康检查（`check_health: true`） |
| | `agent_run` | `gemini_use_write` | 委派任务给任意 CLI / HTTP / ACP Provider，支持 `checkpoint` 或 `worktree` 隔离与进度流式推送 |
| | `agent_cancel` *(grouped)* | `gemini_use_write` | 写入口专用取消动作，按 `task_id` 终止运行中的后台 Agent 任务 |
| **MCP 聚合** | `mcp_proxy_status` | `gemini_use_read` | 查看下游 MCP Server 连接状态与工具列表；传 `refresh: true` 会升级为写权限并在 `gemini_use_read` 中被拦截 |
| | `mcp_proxy_call` | `gemini_use_write` | 按 `<serverId>__<toolName>` 调用任意下游 MCP 工具（同时校验 `mcp_proxy_call` 与目标工具名） |
| **元工具** | `describe` *(grouped)* | `gemini_use_read` | 返回紧凑动作索引或指定动作的完整参数 Schema（对被禁用动作自动脱敏隐藏） |

## 安装、配置与接入指南

### 环境要求

- **Node.js `>= 22.13.0`**（直接用内置 `node:sqlite`，不需要装任何 C++ 编译工具链）
- 本机 `PATH` 中有 **`git`** 和 **`rg`**（`ripgrep`）

### 1. 编译与测试

```bash
npm install
npm run build
npm test
```

### 2. 创建全局配置

如果暂时不建配置文件，`gemini-use` 会默认把 `~/workspace` 和当前启动目录放进 `allowedRoots`，并默认扫描 `~/.agents` 里的本地技能。建议还是先复制一份全局配置，把自己的代码根目录写清楚。

**macOS / Linux**
```bash
mkdir -p ~/.config/gemini-use
cp config.example.yaml ~/.config/gemini-use/config.yaml
```

**Windows (PowerShell)**
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml"
# Windows 同样支持自动回退读取 %APPDATA%\gemini-use\config.yaml
```

配置覆盖顺序从低到高依次为内置默认值、全局 `~/.config/gemini-use/config.yaml`、仓库内 `.gemini-use.yaml`（只放行安全字段），最后是 `GEMINI_USE_*` 环境变量。

> 仓库里的 `.gemini-use.yaml` 只允许覆盖 `defaultProvider`、`defaultIsolation` 和 `maxOutputChars`。像 `allowedRoots`、`allowAllPaths`、`security`、`transport`、`permissions`、`toolExposure`、`allowActions`、`denyActions`、`readOnlyMode`、`auditLog`、`skills`、`processes`、`providers`、`mcpServers`、`stateDir`、`runtime` 这些涉及权限和执行入口的字段会被直接忽略，避免打开陌生仓库时带入任意命令执行风险。

### 3. 接入 Gemini App（全平台统一推荐方案：macOS / Windows / Linux）

#### A. 全平台统一推荐：Tailscale Funnel + 内置 OAuth 2.0 + 系统后台服务（端口 `3847`）

在 **macOS、Windows 和 Linux** 上，官方统一推荐使用 **Tailscale Funnel + 内置 Hash-Only OAuth 2.0 + 系统后台服务**（macOS `LaunchAgent` / Windows 任务计划 / Linux `systemd --user`）接入 Gemini Desktop App：
- **macOS 与 Windows 均支持按工具「始终允许」**：Remote HTTPS MCP 完整支持 Gemini App 的逐工具权限管理（macOS 本地 `stdio`/`--bridge` 目前不支持按工具 Always Allow）。
- **独立用户级后台服务**：macOS 下由 `LaunchAgent` 托管运行，登录钥匙串（Keychain）、系统 TLS、`gh` 与 SSH 全部开箱可用。
- **端口隔离与 Fail-Closed 安全守卫**：远端 OAuth 独占默认端口 **`3847`**，本地 `--bridge` 独占默认端口 **`3848`**；非 OAuth Daemon 若检测到目标端口已暴露在 Tailscale Funnel 下会直接拒绝绑定。

**macOS / Linux** 快速接入：
```bash
node ./dist/index.js remote init    # 启动并验证 127.0.0.1:3847 的 OAuth 服务，再开启 Funnel
node ./dist/index.js remote doctor  # 一键巡检后台服务、环回 /health、Tailscale 与 Funnel 状态
node ./dist/index.js oauth pair     # 开启 5 分钟配对窗口，打印 MCP URL 与 8 位一次性 Passcode
```
随后在 Gemini 桌面端 **「自定义」→「关联应用」→「+ 自定义」** 粘贴 `https://<设备名>.<tailnet>.ts.net/mcp` 并输入 Passcode 完成配对。后续停用运行 `node ./dist/index.js remote disable`（可加 `--revoke-all` 同时吊销全部 Token）。

#### A2. 本地备选模式（`stdio` / `--bridge`，端口 `3848`）

如果不使用 Tailscale（如 Antigravity、Gemini CLI 或离线环境），可继续使用默认 **`stdio`** 模式或 **`--bridge` 模式**（端口 **`3848`**，与 OAuth `3847` 分离）：

```json
{
  "mcpServers": {
    "gemini-use": {
      "command": "/usr/local/bin/node",
      "args": ["/你的路径/gemini-use/dist/index.js", "--bridge"],
      "env": {
        "GEMINI_USE_DAEMON_URL": "http://127.0.0.1:3848/mcp"
      }
    }
  }
}
```

> **macOS 沙箱提醒** 由 Gemini App 直接拉起的本地 Daemon 会继承 macOS Seatbelt 限制（影响 `gh`/SSH 钥匙串访问）。可在终端手动跑 `node dist/index.js --daemon --local`，或直接使用上方推荐的 **LaunchAgent + OAuth** 方案。

#### B. Windows 完整配置与接入指南（Agent 可直接按步执行）

> **给其他 AI Agent 的说明** 如果你是跑在用户 Windows 电脑上的 AI Agent（比如 Antigravity、Gemini CLI、Claude Code、Codex），按下面的 **Step 1 到 Step 5** 依次跑完就能把环境、构建、配置和验证全部搞定。必须由用户在浏览器或 Gemini 桌面端手动点的步骤，都标了 `[需用户操作]`。

先看你用哪个客户端，再选对应路径。
- **Antigravity / Gemini CLI** 原生支持本地 stdio MCP，直接走 **Step 4A**。
- **Windows 版 Gemini 桌面端（如 `1.24.1`）** 目前在「自定义 → 关联应用 → + 自定义」里只认**远程 HTTPS MCP + OAuth 2.0**，还没开本地 stdio 入口。走 **Step 4B（Tailscale Funnel + 内置 OAuth 2.0）** 可以拿到免费固定 HTTPS 域名、无黑框登录自启、默认关闭的配对窗口，重启电脑也不用重新配对。

##### Step 1. 定位 Node.js `>= 22.13.0`（兼容 `nvm-windows` 多版本共存）

```powershell
$NODE22 = (Get-Command node -ErrorAction SilentlyContinue).Source
$ver = if ($NODE22) { & $NODE22 -p "process.versions.node" } else { "0.0.0" }
if ([version]$ver -lt [version]"22.13.0") {
  $nvmDir = if ($env:NVM_HOME) { $env:NVM_HOME } else { "$env:APPDATA\nvm" }
  $found = Get-ChildItem -Path $nvmDir -Directory -Filter "v22*" -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
  if ($found) { $NODE22 = Join-Path $found.FullName "node.exe" }
}
& $NODE22 -v  # 必须输出 >= v22.13.0
```

##### Step 2. 安装 `ripgrep` 并编译 `gemini-use`

```powershell
if (-not (Get-Command rg -ErrorAction SilentlyContinue)) {
  winget install --id BurntSushi.ripgrep.MSVC -e --accept-source-agreements --accept-package-agreements
}

Set-Location "<你的 gemini-use 仓库路径>"
$env:PATH = "$(Split-Path $NODE22);$env:PATH"
npm install
npm run build
npm test
```

##### Step 3. 生成全局配置与配套路由 Skill

```powershell
# 创建全局配置（按需修改 security.allowedRoots 为用户的真实代码目录）
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml" -Force

# 安装配套 gemini-use-routing Skill
foreach ($dir in @("$env:USERPROFILE\.agents\skills\gemini-use-routing", "$env:USERPROFILE\.gemini\skills\gemini-use-routing")) {
  New-Item -ItemType Directory -Force $dir | Out-Null
  Copy-Item "skills\gemini-use-routing\SKILL.md" "$dir\SKILL.md" -Force
}
```

##### Step 4A. 接入 Antigravity / Gemini CLI（本地 Stdio）

把下面的 JSON 写入 `%USERPROFILE%\.gemini\config\mcp_config.json`（Antigravity）或 `%USERPROFILE%\.gemini\settings.json`（Gemini CLI），替换成实际的 `$NODE22` 和仓库绝对路径。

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

##### Step 4B. 接入 Windows 版 Gemini 桌面端（Tailscale Funnel + 内置 OAuth 2.0）

1. **装好并开启 Tailscale Funnel**
   - 还没装的话，跑 `winget install --id Tailscale.Tailscale -e`。
   - `[需用户操作]` 登录 Tailscale，在 Tailscale Admin Console 的 **DNS** 页面里打开 **MagicDNS** 和 **Enable HTTPS**，并确认 Tailnet ACL 的 `nodeAttrs` 里有 `"attr": ["funnel"]`。
2. **一键初始化远程通道、OAuth 存储与 Windows 无弹窗自启服务**
   ```powershell
   & $NODE22 .\dist\index.js remote init
   ```
   - 这条命令会自动跑 `tailscale funnel --bg 3847`（拿到固定域名 `https://<设备名>.<tailnet>.ts.net`），初始化只存哈希的 `oauth.db` 并用 `icacls` 收紧 NTFS 权限，顺手把登录静默自启的 Windows 任务计划 `GeminiUseDaemon` 建好。
   - 首次开 Funnel 时如果终端吐出一个 Tailscale 网页确认链接，`[需用户操作]` 在浏览器里点一下确认，再重跑一次 `remote init`。
   - 443 端口被占了可以加 `--funnel-port 8443`（或 `10000`）；想改用 Cloudflare Named Tunnel 或 ngrok 这类自定义域名就传 `--public-url https://mcp.yourdomain.com`；不想装自启服务可以加 `--no-service`。
3. **开启 5 分钟配对窗口（平时默认关闭，避免公网暴露审批页）**
   ```powershell
   & $NODE22 .\dist\index.js oauth pair
   ```
   记下终端打印的 `MCP Server URL`（`https://<设备名>.<tailnet>.ts.net/mcp`）和 8 位一次性 `Passcode`（`XXXX-XXXX`）。需要更短或更长窗口时可以加 `--ttl <秒数>`（30 到 900 秒）。
4. **`[需用户操作]` 在 Windows Gemini 桌面端完成关联**
   - 点左侧栏 **「自定义」→ 顶部「关联应用」→「+ 自定义」**。
   - 在「MCP 服务器网址」填入终端输出的 `MCP Server URL`，点「下一步」。
   - 浏览器跳出审批页后，核对一下 `Redirect URI`，填上 8 位 `Passcode` 点 **Approve**。
   - 审批通过后配对窗口会立刻自动关闭。以后重启 Windows，Tailscale 和 `GeminiUseDaemon` 会自己拉起来，Gemini 桌面端靠 Refresh Token 自动续连，不用再配对。
   - 顺手也可以在 **「自定义」→ 顶部「技能」** 导入 `skills/gemini-use-routing/SKILL.md`。

##### Step 5. 验证与日常运维命令

在 Gemini 桌面端新开一个对话，把下面这句发出去。
> 调用 `agent_list_providers(check_health: true)`，看看当前本机有哪些编程 Agent 已经就绪。

> **Gemini App 工具审批与「始终允许」设置（Windows 与 macOS 差异）**：Gemini App 首次调用某个 MCP 工具（如 `shell_exec`、`fs_edit`）时会弹出客户端确认卡片：
> - **Windows 版 Gemini App**：除按次弹窗外，还支持集中管理——点击确认卡片上的 **「查看权限」**，或在左侧栏 **「自定义」→ 顶部「关联应用」→ 找到 `Gemini Use` → 点击右侧 `...` → 管理权限**，即可一次性将常用工具设为 **「始终允许」**。
> - **macOS 版 Gemini App**：没有集中「管理权限」列表，而是在通过 Remote HTTPS + OAuth 2.0 接入后，每个工具首次触发时弹出 **「允许一次 / 始终允许 / 拒绝」** 卡片；点一次 **「始终允许」** 后，该工具在后续对话中就不会再重复询问。
> - **macOS 两键授权分组模式（`v0.9.0+`）**：如果不想逐个确认 25 个工具，可在 `~/.config/gemini-use/config.yaml` 中设置 `permissions.toolExposure: grouped`（或环境变量 `GEMINI_USE_TOOL_EXPOSURE=grouped`）并重启 Daemon。`gemini-use` 将只暴露 **2 个** CQRS 入口工具——`gemini_use_read`（只读）与 `gemini_use_write`（写入/执行），并在服务端统一执行 `allowActions`、`denyActions`、`readOnlyMode` 与脱敏审计日志（`<stateDir>/logs/tool-audit.jsonl`）。
> - **服务端权限管理与紧急只读开关**：运行 `gemini-use permissions status` 查看当前策略，或运行 `gemini-use permissions readonly on|off` 无需重启 Daemon 即可跨所有活跃会话立即冻结/恢复写操作。
> - **安全建议**：如果同时开启了 `allowAllPaths: true` 并为 `shell_exec` / `fs_edit`（或 `gemini_use_write`）开启了「始终允许」，建议在做大范围改动前先让 Gemini 调用 `git_checkpoint` 打快照，出错时可随时通过 `git_rollback` 一键回滚。

日常维护主要用下面这几条命令。
```powershell
& $NODE22 .\dist\index.js remote doctor      # 一键巡检后台服务、环回 OAuth 健康、Tailscale 与 Funnel 状态
& $NODE22 .\dist\index.js remote disable     # 安全关闭 Funnel、卸载后台服务并清理 remote.json（支持 --revoke-all）
& $NODE22 .\dist\index.js oauth status       # 查看 Daemon 状态、公网 URL、配对窗口与已配对客户端
& $NODE22 .\dist\index.js oauth pair         # 重新开启 5 分钟配对窗口（支持 --ttl <秒数>）
& $NODE22 .\dist\index.js oauth close        # 提前关闭当前配对窗口
& $NODE22 .\dist\index.js oauth revoke <id>  # 吊销指定 OAuth 客户端及其全部会话
& $NODE22 .\dist\index.js oauth revoke-all   # 紧急一键吊销全部远端 Token 并踢掉活跃会话（支持离线执行）
& $NODE22 .\dist\index.js service install    # 手动安装后台自启服务（支持 --oauth / --local / --port / --public-url）
& $NODE22 .\dist\index.js service status     # 查看 Windows 任务计划 / macOS LaunchAgent / Linux systemd --user 状态
& $NODE22 .\dist\index.js service restart    # 重启后台自启 Daemon
& $NODE22 .\dist\index.js service uninstall      # 卸载后台自启服务（Funnel 仍开启时默认拦截，可加 --force）
& $NODE22 .\dist\index.js permissions status     # 查看在线/离线 toolExposure、allow/deny 策略、readOnlyMode 与审计日志路径
& $NODE22 .\dist\index.js permissions readonly on|off  # 跨所有活跃会话即时冻结/恢复写操作（持久化，重启后仍生效）
```

#### C. Linux 与 WSL2（Windows Gemini 桌面端直连 WSL2 开发环境）

如果你在 **Windows 上用 Gemini 桌面端**，但代码仓库、工具链和编程 Agent 全放在 **WSL2**（Ubuntu / Debian 等）或独立 **Linux 主机**里，直接把 `gemini-use` 装在 WSL2 或 Linux 里就行，靠 **Tailscale Funnel + 内置 OAuth 2.0 + `systemd --user`** 就能连上。

1. **前置检查（WSL2 推荐）**
   - 确认 WSL2 打开了 `systemd`（跑一下 `systemctl --user status`；如果没开，往 `/etc/wsl.conf` 写入 `[boot]` 和 `systemd=true`，再在 Windows PowerShell 里 `wsl --shutdown` 重启 WSL2）。
   - **WSL2 不用重复装 Tailscale** 只要 Windows 宿主机装好了 Tailscale（开了 MagicDNS、HTTPS 和 Funnel ACL），WSL2 默认开启 `localhostForwarding=true`，你在 WSL2 里跑 `gemini-use remote init` 时它会自动找到并调用 `/mnt/c/Program Files/Tailscale/tailscale.exe`，把宿主机的固定域名直接转到 WSL2 的 `127.0.0.1:3847`。纯 Linux 主机照常装 Linux 版 `tailscale` 就行。
2. **在 WSL2 / Linux 里构建并一键初始化**
   ```bash
   # 确保 Node.js >= 22.13.0、git、rg 已就绪
   npm install && npm run build && npm test
   mkdir -p ~/.config/gemini-use && cp config.example.yaml ~/.config/gemini-use/config.yaml

   # 一键配置 Tailscale Funnel + Hash-Only oauth.db + systemd --user 自启服务
   node ./dist/index.js remote init
   ```
   - `remote init` 会自动写好并启动 `~/.config/systemd/user/gemini-use-daemon.service`，同时把当前 `PATH` 带进去，保证 `nvm`、`rg` 和各 Agent CLI 都能找到。
   - 无桌面登录会话的纯 Linux 服务器，建议补跑一条 `sudo loginctl enable-linger $USER`，开机不用登录也能常驻。
3. **开启 5 分钟配对窗口并在 Windows Gemini 桌面端关联**
   ```bash
   node ./dist/index.js oauth pair
   ```
   把打印出来的 `MCP Server URL` 贴进 Windows Gemini 桌面端（**自定义 → 关联应用 → + 自定义**），浏览器里输入 8 位 `Passcode` 即可。后续管理同样用 `oauth status`、`oauth revoke-all` 和 `service status|restart|uninstall`。

## 配套路由技能 (`gemini-use-routing`)

仓库里附带了一份现成的路由技能 [`skills/gemini-use-routing/SKILL.md`](./skills/gemini-use-routing/SKILL.md)。它帮 Gemini App 判断什么时候用自带文件工具，什么时候切到 `gemini-use`，包括跨仓和远端场景下的「两次弹窗」工作流（`repo_gather` / `fs_read_many` 摸清上下文，再一次 `fs_batch_edit` 落盘验证）、`shell_batch`、`process_control` / `process_inspect`、`skill_inspect` / `skill_run`、`git_inspect` / `git_stage_and_commit`，以及多 Agent 委派和 `mcp_proxy_*`。

- **在 Gemini App 中导入** 打开 Skills Manager 导入 `skills/gemini-use-routing/SKILL.md`，或者直接在对话里让 Gemini 从这个仓库导入。
- **在其他 Agent CLI 中复用** 把 `skills/gemini-use-routing` 目录复制到 `~/.agents/skills/` 或项目的 `.agents/skills/` 即可。

## 常用环境变量

- `GEMINI_USE_CONFIG` 指定全局 `config.yaml` 路径
- `GEMINI_USE_TOOL_EXPOSURE` 覆盖工具暴露模式：`flat`（默认）或 `grouped`
- `GEMINI_USE_READ_ONLY` 设为 `true` 或 `1` 强制开启 `readOnlyMode`（单调收紧：`false`/`0` 不会弱化 `config.yaml` 中的只读设置）
- `GEMINI_USE_ROOTS` 工作区根目录白名单（macOS 和 Linux 用 `:` 分隔，Windows 用 `;` 分隔）
- `GEMINI_USE_ALLOW_ALL` 设为 `true` 或 `1` 放开目录白名单限制
- `GEMINI_USE_SKILL_ROOTS` 覆盖本地技能搜索目录（多目录用系统路径分隔符拼，设为空字符串 `""` 可关闭本地技能）
- `GEMINI_USE_STATE_DIR` 存放 `tasks.db`、`oauth.db`、JSONL 日志与 Worktree 的目录（默认 `~/.gemini-use/state`）
- `GEMINI_USE_MAX_OUTPUT_CHARS` 单次工具返回的最大字符数（默认 `30000`）
- `GEMINI_USE_MODE` 运行模式，可选 `stdio`（默认）、`daemon` 或 `bridge`
- `GEMINI_USE_HOST` / `GEMINI_USE_PORT` / `GEMINI_USE_AUTH_TOKEN` HTTP Daemon 监听地址与可选静态 Bearer 鉴权
- `GEMINI_USE_DAEMON_URL` / `GEMINI_USE_AUTO_START_DAEMON` `--bridge` 模式连接的 Daemon 地址与自动拉起开关（默认开启，设为 `false` 关闭）
- `GEMINI_USE_AGY_BIN` / `GEMINI_USE_CLAUDE_BIN` / `GEMINI_USE_CODEX_BIN` / `GEMINI_USE_T3CODE_URL` / `GEMINI_USE_T3CODE_DISPATCH_PATH` 覆盖默认 Agent 的可执行文件路径或 HTTP 接口地址
- `GEMINI_USE_OAUTH` / `GEMINI_USE_PUBLIC_URL` / `GEMINI_USE_OAUTH_REDIRECT_URIS` / `GEMINI_USE_OAUTH_CLIENT_ID` / `GEMINI_USE_OAUTH_CLIENT_SECRET` / `GEMINI_USE_TAILSCALE_BIN` 远程 OAuth 2.0 与 Tailscale Funnel 配置项

更完整的架构设计与接口规格可以看 [`docs/DESIGN.md`](./docs/DESIGN.md)。

## 许可证

[MIT + No Capture License (MITNC-1.1)](./LICENSE)
