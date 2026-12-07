# gemini-use

[English](./README.md) | **简体中文**

**`gemini-use` 是专为 Gemini App 打造的跨平台（macOS / Linux / Windows）统一本地开发 MCP 运行时网关**（同时兼容其他标准 MCP 客户端）。

它把文件读写、流式代码检索、持久化终端、Git 安全快照与并行 Worktree、多 Agent CLI/HTTP/ACP 编排以及下游 MCP 聚合全部收敛到单一入口，让 Gemini App 像原生使用 `agy`、Claude Code 或 Codex 一样流畅操控本地开发环境。

## 架构总览与交互流程

### 1. 系统架构与数据流

```mermaid
flowchart LR
  Client["Gemini App / MCP 客户端"]
  subgraph Transport["传输与接入层"]
    Stdio["单进程 Stdio（默认）"]
    Bridge["轻量 Stdio Bridge（--bridge）"]
    Daemon["常驻 Streamable HTTP Daemon（--daemon）"]
  end
  subgraph Core["gemini-use 运行时核心"]
    Sec["PathGuard (realpath) 与 CommandGuard"]
    Tools["原子工具 (fs_read / fs_edit / fs_search / shell_exec)"]
    Git["Git 安全网 (Checkpoint / Rollback / Worktree)"]
    TM["TaskManager (node:sqlite + JSONL + ProgressBridge)"]
    Reg["ProviderRegistry (CLI / HTTP / ACP)"]
    Proxy["McpProxyHub (命名空间隔离 + 过滤 + 审计)"]
  end
  subgraph Local["本机环境"]
    FS["工作区文件与 Git 仓库"]
    Agents["agy / claude / codex / kimi / opencode / t3code"]
    DownMCP["下游 MCP (GitHub / DB / Browser)"]
  end

  Client -->|Stdio| Stdio --> Sec
  Client -->|Stdio| Bridge -->|Streamable HTTP| Daemon --> Sec
  Sec --> Tools --> FS
  Sec --> Git --> FS
  Sec --> TM --> Reg --> Agents
  Sec --> Proxy --> DownMCP
```

### 2. Agent 委派、流式日志与回滚时序

```mermaid
sequenceDiagram
  participant User as Gemini App
  participant MCP as gemini-use
  participant Git as Git 引擎
  participant Agent as 本地 Agent (CLI / HTTP / ACP)
  participant DB as SQLite 与 JSONL 日志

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
  MCP-->>User: 立即返回 task_id（异步不超时）
  loop 流式推送与增量拉取
    Agent-->>MCP: stdout / NDJSON / ACP session/update
    MCP->>DB: 追加 JSONL 事件 (seq) + 20/80 头尾缓冲
    MCP-->>User: 可选推送 notifications/progress
    User->>MCP: agent_status(task_id, offset_line)
    MCP-->>User: 返回增量事件与 next_offset_line
  end
  User->>MCP: git_diff(workdir)
  alt 改动验收通过
    User->>MCP: git_worktree_apply（若为 worktree 模式）
  else 改动不符合预期
    User->>MCP: git_rollback(workdir, checkpoint_id)
  end
```

## 核心功能原理

- **路径安全守卫（`src/security/path-guard.ts`）**：启动期对白名单目录执行 `fs.realpathSync`，访问已存在文件时做 `fs.realpath`，新建文件时向上回溯最近存在祖先做实化校验，彻底拦截符号链接逃逸（`SYMLINK_ESCAPE`）。同时兼容 POSIX 根目录 `/`、Windows 盘符根目录（如 `C:\`）以及 APFS / NTFS 大小写不敏感文件系统。
- **原子文件读写与乐观锁（`src/tools/fs.ts`）**：`fs_read` 抽样前 8KB 拦截含 `\0` 的二进制文件，`<= 2MB` 整读并返回整文件 `sha256`，`> 2MB` 按行流式读取至 `end_line` 即关闭流（`sha256: null`）。`fs_edit` 使用回调替换（`() => new_text`）消除 `$&`/`$$` 语法破坏，支持 `expected_hash` 防并发脏写与 `dry_run` diff 预览，落盘采用同目录临时文件 + `fs.rename` 原子替换并保留文件权限位。
- **跨平台持久化终端与进程树回收（`src/tools/shell.ts`、`src/runtime/process-group.ts`）**：
  - **macOS / Linux**：自动探测 `/bin/zsh` → `/bin/bash` → `/bin/sh`，通过 `EXIT` trap 将 `$PWD` 写入独立临时文件（`0600`）实现无污染 `cwd` 追踪；超时或取消时以 `process.kill(-pgid)` 回收整棵进程组。
  - **Windows**：自动探测 `pwsh.exe` / `powershell.exe`（`-NoProfile -NonInteractive`），通过 `try { ... } finally` 将 `(Get-Location).Path` 写入独立临时文件；超时或取消时调用 `taskkill /PID <pid> /T /F` 回收整棵进程树，并启用 `windowsHide: true` 防止弹出黑框。
- **零污染 Git 快照与并行 Worktree（`src/git/`）**：`git_checkpoint` 使用临时目录内尚未创建的 `GIT_INDEX_FILE` 依次执行 `read-tree HEAD` → `add -A` → `write-tree` → `commit-tree` → `update-ref refs/gemini-use/checkpoints/<id>`，同时捕获 tracked 与 untracked 文件且完全不碰用户的 stash 栈；`git_rollback` 执行 `git clean -fd`（不加 `-x`）严格保护 `.env` 等 `.gitignore` 文件；`isolation: "worktree"` 为并发 Agent 分配独立分支与目录，验收后可用 `git_worktree_apply` 一键合入。
- **声明式多 Agent 编排与双向 ACP（`src/providers/`）**：通过 `config.yaml` 声明即可接入任意 CLI、HTTP 或 ACP 协议 Agent。`AcpAdapter` 实现完整双向 JSON-RPC 2.0 握手与会话（`initialize` → `session/new` / `session/load` → `session/prompt`），对 Agent 发起的 `fs/read_text_file` 与 `fs/write_text_file` 反向回调强制经由 `PathGuard` 鉴权。
- **SQLite 持久化与有界日志（`src/runtime/`）**：采用 Node 内置 `node:sqlite` 落盘任务状态，重启时自动对账僵尸进程（macOS/Linux 用 `ps`，Windows 用 `tasklist`）并按 TTL 清理过期记录与 `.jsonl` 日志；内存预览采用 `20% 头 + 80% 尾` 字符缓冲防止 OOM。
- **下游 MCP 聚合网关（`src/mcp-proxy/`）**：在 `config.yaml` 的 `mcpServers` 中统一声明外部 stdio 或 Streamable HTTP MCP，自动以 `<serverId>__<toolName>` 命名空间暴露，支持 `allowTools`/`denyTools` 通配符过滤（`deny` 优先）与统一审计日志。

## 内置 15 个工具一览

| 分类 | 工具名 | 作用 |
| :--- | :--- | :--- |
| **文件与检索** | `fs_read` | 带行号与 `sha256` 读文件（拒二进制、`>2MB` 流式读）或列目录 |
| | `fs_edit` | 原子精准替换 / 创建 / 覆写，支持 `expected_hash` 乐观锁与 `dry_run` |
| | `fs_search` | 流式 `ripgrep` 内容或文件名检索，全局上限截断 |
| **持久化终端** | `shell_exec` | 跨平台按 `session_id` 保持 `cwd`，支持进程树超时清理 |
| **Git 安全网** | `git_diff` | 输出 `git status`、`diff --stat` 与有界 diff |
| | `git_checkpoint` | 基于临时索引捕获 tracked + untracked 快照（不污染 stash） |
| | `git_rollback` | 回滚到指定快照，严格保留 `.env` 等 `.gitignore` 文件 |
| | `git_worktree_list` | 列出仓库所有 Git worktree（含并行 Agent 隔离目录） |
| | `git_worktree_apply` | 自动提交隔离 worktree 改动并合并回主仓库 |
| | `git_worktree_cleanup` | 清理隔离 worktree 并删除对应分支 |
| **Agent 委派** | `agent_run` | 委派任务给任意 CLI / HTTP / ACP Provider（支持 `checkpoint` / `worktree`） |
| | `agent_status` | 查询持久化任务状态、按 `offset_line` 增量读 JSONL 日志或取消任务 |
| | `agent_list_providers` | 列出已注册 Provider 能力并支持健康检查（`check_health: true`） |
| **MCP 聚合** | `mcp_proxy_status` | 查看或刷新（`refresh: true`）下游 MCP Server 连接状态与工具列表 |
| | `mcp_proxy_call` | 按 `<serverId>__<toolName>` 调用任意下游 MCP 工具 |

## 安装、配置与接入指南

### 环境要求

- **Node.js `>= 22.13.0`**（使用原生 `node:sqlite`，零 C++ 编译依赖）
- 本机 `PATH` 中已安装 **`git`** 与 **`rg`**（`ripgrep`）

### 第一步：编译与测试

```bash
npm install
npm run build
npm test
```

### 第二步：创建全局配置

**macOS / Linux：**
```bash
mkdir -p ~/.config/gemini-use
cp config.example.yaml ~/.config/gemini-use/config.yaml
```

**Windows（PowerShell）：**
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\gemini-use" | Out-Null
Copy-Item config.example.yaml "$env:USERPROFILE\.config\gemini-use\config.yaml"
# Windows 同样支持自动回退读取 %APPDATA%\gemini-use\config.yaml
```

配置合并优先级（由低到高）：
`内置默认 < ~/.config/gemini-use/config.yaml < <repo>/.gemini-use.yaml（仅安全字段）< GEMINI_USE_* 环境变量`

> 安全说明：仓库级 `.gemini-use.yaml` 仅允许覆盖 `defaultProvider`、`defaultIsolation` 和 `maxOutputChars`，严格拒绝 `allowedRoots`、`providers`、`mcpServers` 等字段，杜绝打开第三方仓库引发的 RCE 风险。

### 第三步：在 Gemini App 中配置 MCP

#### 方式 1：通过 Gemini App 图形界面（连接到 MCP 服务器 → 本地 MCP）

| 表单项 | macOS / Linux 填写值 | Windows 填写值 |
| :--- | :--- | :--- |
| **名称** | `gemini-use` | `gemini-use` |
| **说明** | 统一本地开发运行时：文件、终端、Git、多 Agent 编排与 MCP 聚合 | 统一本地开发运行时：文件、终端、Git、多 Agent 编排与 MCP 聚合 |
| **命令** | `/usr/local/bin/node /你的路径/gemini-use/dist/index.js` | `node C:\你的路径\gemini-use\dist\index.js` |
| **授予完整文件访问权限** | **勾选**（由 `gemini-use` 内部 `PathGuard` 限制白名单目录） | **勾选**（由 `gemini-use` 内部 `PathGuard` 限制白名单目录） |

#### 方式 2：通过 JSON 配置（单进程 Stdio vs 常驻 Daemon + Bridge）

**单进程 Stdio（最简单）：**
```json
{
  "mcpServers": {
    "gemini-use": {
      "command": "/usr/local/bin/node",
      "args": ["/你的路径/gemini-use/dist/index.js"]
    }
  }
}
```

**常驻 Streamable HTTP Daemon + Stdio Bridge（强烈推荐：脱离 macOS 沙箱限制 + 多会话保活）：**
1. 先在你自己的终端启动常驻 Daemon（默认 `http://localhost:3847/mcp`，可选设 `GEMINI_USE_AUTH_TOKEN`）：
   ```bash
   npm run daemon
   ```
2. Gemini App 以 `--bridge` 模式接入（客户端断连或重启 stdio 进程时，后台任务与 `shell_exec` 的 `cwd` 均不丢失）：
   ```json
   {
     "mcpServers": {
       "gemini-use": {
         "command": "/usr/local/bin/node",
         "args": ["/你的路径/gemini-use/dist/index.js", "--bridge"],
         "env": {
           "GEMINI_USE_DAEMON_URL": "http://localhost:3847/mcp"
         }
       }
     }
   }
   ```

> **macOS 沙箱注意事项**：使用单进程 `stdio` 模式时，由 Gemini App 直接拉起的子进程会继承 App 的 macOS Seatbelt 沙箱（即便已勾选「授予完整文件访问权限」），系统仍会拦截子进程访问登录钥匙串（Keychain）与系统 TLS 证书信任库，导致 `gh`、SSH 等工具报 `x509: OSStatus -26276` 或 `HTTP 401: Bad credentials`。切换到 **Daemon + `--bridge` 模式**（在你自己的终端跑 `npm run daemon`）即可完全脱离 Gemini App 沙箱，无缝使用 Keychain、系统证书与长耗时后台 Agent。

### 第四步：验证生效

在 Gemini App 新开一个对话，直接发送：
> 调用 `agent_list_providers(check_health: true)`，看看当前本机有哪些编程 Agent 已经就绪。

## 配套路由技能（`gemini-use-routing`）

仓库已内置配套的 Agent Skill：[`skills/gemini-use-routing/SKILL.md`](./skills/gemini-use-routing/SKILL.md)，用于指导 Gemini App 根据任务粒度自动决策——小范围查改走 `fs_read` / `fs_edit` / `shell_exec` 原子闭环，跨文件重构走 `checkpoint` 委派，同仓并发任务走 `worktree` 隔离，外部服务走 `mcp_proxy_*`。

- **在 Gemini App 中导入**：在 Skills Manager 中导入 `skills/gemini-use-routing/SKILL.md`，或直接让 Gemini 从本仓库导入。
- **跨机或其他 Agent CLI 复用**：将 `skills/gemini-use-routing` 目录复制到 `~/.agents/skills/` 或项目 `.agents/skills/` 下即可。

## 常用环境变量

- `GEMINI_USE_CONFIG`：指定全局 `config.yaml` 路径
- `GEMINI_USE_ROOTS`：工作区根目录白名单（macOS/Linux 用 `:` 分隔，Windows 用 `;` 分隔）
- `GEMINI_USE_ALLOW_ALL`：设为 `true` 或 `1` 放开目录白名单限制
- `GEMINI_USE_STATE_DIR`：SQLite 数据库、JSONL 日志与 Worktree 存储目录（默认 `~/.gemini-use/state`）
- `GEMINI_USE_MAX_OUTPUT_CHARS`：单次工具返回最大字符数（默认 `30000`）
- `GEMINI_USE_MODE`：运行模式，`stdio`（默认）、`daemon` 或 `bridge`
- `GEMINI_USE_HOST` / `GEMINI_USE_PORT` / `GEMINI_USE_AUTH_TOKEN`：HTTP Daemon 监听地址与可选 Bearer 鉴权
- `GEMINI_USE_DAEMON_URL`：`--bridge` 模式连接的 Daemon 地址

更完整的架构设计与接口规格请参阅 [`docs/DESIGN.md`](./docs/DESIGN.md)。
