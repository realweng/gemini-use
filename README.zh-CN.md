# gemini-use

[English](./README.md) | **简体中文**

**`gemini-use` 是为 Gemini App 打造的本地「义肢」Agent MCP 运行时**——一套跨平台（macOS / Linux / Windows）的本地执行躯干，让 Gemini App（及任意 MCP 客户端）真正拥有在宿主机上独立闭环工作的双手。

无需拼装一堆零散的 MCP 服务或反复授权目录，`gemini-use` 将全部本地开发能力收敛为单一入口：带 `realpath` 守卫的文件与目录树探索、带 LIFO 回滚的两阶段原子批量编辑、持久化终端与托管后台开发服务、零 stash 污染的 Git 快照与并行 Worktree、可执行本地 `~/.agents` 技能体系、多 Agent CLI/HTTP/ACP 编排（`agy`、Claude Code、Codex、Kimi、Aider、OpenCode、`t3code`），以及下游 MCP 聚合代理。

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

## 内置 25 个工具一览

| 分类 | 工具名 | 作用 |
| :--- | :--- | :--- |
| **文件与检索** | `fs_read` | 带行号与 `sha256` 读文件（拒二进制、`>2MB` 流式读）、列目录或有界 BFS 目录树（`depth` 1–4） |
| | `fs_read_many` | 单次批量读取最多 20 个文件/目录（支持 `full` 全文或 `outline` 符号大纲模式） |
| | `repo_gather` | 一次弹窗完成发现：单次聚合 Git 状态、去重且带随机 nonce 包裹的仓库指令、代码搜索与大纲读取 |
| | `fs_edit` | 原子精准替换 / 创建 / 覆写，支持 `expected_hash` 乐观锁与 `dry_run` |
| | `fs_batch_edit` | 两阶段原子批量编辑（支持 `replace`/`patch`/`create`/`overwrite`/单文件 `delete`/`rename`），带仓外 Git 快照、同卷 LIFO 回滚与内联 `verify_cmds` |
| | `fs_search` | 流式 `ripgrep` 内容或文件名检索，全局上限截断 |
| **终端与进程** | `shell_exec` | 跨平台按 `session_id` 保持 `cwd`，支持进程树超时清理 |
| | `shell_batch` | 单次授权按序执行最多 10 条 Shell 命令（共享 `cwd`，默认遇错即停） |
| | `process_inspect` | 只读查看托管后台进程（`list` / 环回探活 `status` / 磁盘游标增量 `logs`） |
| | `process_control` | 启动、停止、重启跨会话后台服务（1h 空闲自动回收、环回就绪探活与 macOS 钥匙串模式回显） |
| **本地技能** | `skill_inspect` | 只读检索与分页读取本地 `~/.agents` 技能（跳过 `.disabled-*`、支持 `@scope` 与大文件 TOC） |
| | `skill_run` | 无 Shell `execFile` 执行 `<skillDir>/scripts/*` 脚本（`realpath` 校验与环境变量族剥离） |
| **Git 安全网** | `git_diff` | 输出 `git status`、`diff --stat` 与有界 diff |
| | `git_inspect` | 单次只读 Git 聚合视图（分支、status、最近 log、diff stat、排除 lockfile 的 diff，或单提交 `commit` 详情） |
| | `git_stage_and_commit` | 单次本地结构化提交（可选建分支、暂存并提交，不含 `push`/`reset`） |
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

### 第三步：接入 Gemini App（macOS / Linux 与 Windows）

#### A. macOS / Linux（原生本地 MCP，无需 Tailscale）

macOS 版 Gemini App 原生支持本地 MCP，推荐直接使用 **`--bridge` 模式**（`v0.4.2+` 默认自动探测 `/health` 并后台拉起本地 Daemon，多会话自动复用，无需手动启服务）：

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

> **macOS 沙箱注意事项**：由 Gemini App 沙箱直接拉起的子进程会继承 macOS Seatbelt 沙箱，无法访问登录钥匙串（Keychain）与系统 TLS 证书信任库（可能导致 `gh`、SSH 等报 `x509: OSStatus -26276` 或 `HTTP 401`）。如需脱离沙箱执行命令，在本机终端运行 `npm run daemon`，Gemini App 的 `--bridge` 会自动探测并复用该终端实例。

#### B. Windows 完整配置与接入指南（Agent 可直接按步骤执行）

> **给其他 AI Agent 的执行手册**：如果你是在用户 Windows 电脑上运行的 AI Agent（如 Antigravity、Gemini CLI、Claude Code、Codex），请按以下 **Step 1 → Step 5** 顺序自动完成环境检测、构建、配置与验证；需要用户在浏览器或 Gemini 桌面端手动点击的环节均已标注 `[需用户操作]`。

**客户端路径选择**：
- **Antigravity / Gemini CLI**：原生支持本地 stdio MCP，直接执行 **Step 4A**。
- **Windows 版 Gemini 桌面端（如 `1.24.1`）**：目前「自定义 → 关联应用 → + 自定义」**仅支持远程 HTTPS MCP + OAuth 2.0**，暂未开放本地 stdio 入口。请执行 **Step 4B（Tailscale Funnel + 内置 OAuth 2.0）**——零域名费用、永久固定域名、Windows 任务计划程序无黑框登录自启、配对窗口默认关闭且重启免重连。

##### Step 1：检测 Node.js `>= 22.13.0`（兼容 `nvm-windows` 多版本共存）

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

##### Step 2：安装 `ripgrep` 并编译 `gemini-use`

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

##### Step 3：生成全局配置与配套路由 Skill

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

##### Step 4A：接入 Antigravity / Gemini CLI（本地 Stdio）

将以下 JSON 写入 `%USERPROFILE%\.gemini\config\mcp_config.json`（Antigravity）或 `%USERPROFILE%\.gemini\settings.json`（Gemini CLI），替换为实际的 `$NODE22` 与仓库绝对路径：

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

##### Step 4B：接入 Windows 版 Gemini 桌面端（Tailscale Funnel + 内置 OAuth 2.0）

1. **安装并启用 Tailscale Funnel**：
   - 若未安装 Tailscale，执行：`winget install --id Tailscale.Tailscale -e`
   - `[需用户操作]` 登录 Tailscale，在 Tailscale Admin Console → **DNS** 中开启 **MagicDNS** 与 **Enable HTTPS**，并确保 Tailnet ACL 的 `nodeAttrs` 包含 `"attr": ["funnel"]`。
2. **一键初始化远程通道、OAuth 存储与 Windows 无弹窗自启服务**：
   ```powershell
   & $NODE22 .\dist\index.js remote init
   ```
   - 该命令会自动执行 `tailscale funnel --bg 3847`（获取永久固定域名 `https://<设备名>.<tailnet>.ts.net`）、初始化 Hash-Only `oauth.db` 并通过 `icacls` 收紧 NTFS 权限，同时注册登录时静默启动的 Windows 任务计划 `GeminiUseDaemon`。
   - 若首次启用 Funnel 时终端输出 Tailscale 网页确认链接，`[需用户操作]` 浏览器打开确认后重新运行一次 `remote init`。
   - 若 443 端口已被占用，可加 `--funnel-port 8443`；若改用 Cloudflare Named Tunnel / ngrok 等自定义固定域名，可加 `--public-url https://mcp.yourdomain.com`。
3. **开启 5 分钟配对窗口（平时默认关闭，防止公网暴露审批页）**：
   ```powershell
   & $NODE22 .\dist\index.js oauth pair
   ```
   记下终端输出的 `MCP Server URL`（`https://<设备名>.<tailnet>.ts.net/mcp`）与一次性 8 位 `Passcode`（`XXXX-XXXX`）。
4. **`[需用户操作]` 在 Windows Gemini 桌面端完成关联**：
   - 打开左侧栏 **「自定义」→ 顶部「关联应用」→「+ 自定义」**
   - 在「MCP 服务器网址」填入终端输出的 `MCP Server URL`，点击「下一步」
   - 在弹出的浏览器审批页中核对 `Redirect URI`，输入终端打印的 8 位 `Passcode` 并点击 **Approve**
   - 审批完成后配对窗口**自动关闭**；后续重启 Windows 后 Tailscale 与 `GeminiUseDaemon` 会自动恢复，Gemini 桌面端通过 Refresh Token 无感续连，无需再次配对。
   - （可选）在 **「自定义」→ 顶部「技能」** 导入 `skills/gemini-use-routing/SKILL.md`。

##### Step 5：验证生效与日常运维命令

在 Gemini 桌面端新开对话，发送：
> 调用 `agent_list_providers(check_health: true)`，看看当前本机有哪些编程 Agent 已经就绪。

常用远程运维命令：
```powershell
& $NODE22 .\dist\index.js oauth status       # 查看 Daemon 状态、公网 URL、配对窗口与已配对客户端
& $NODE22 .\dist\index.js oauth pair         # 重新开启 5 分钟配对窗口（新增设备或重新配对）
& $NODE22 .\dist\index.js oauth close        # 提前关闭当前配对窗口
& $NODE22 .\dist\index.js oauth revoke <id>  # 吊销指定 OAuth 客户端及其全部会话
& $NODE22 .\dist\index.js oauth revoke-all   # 紧急一键吊销全部远端 Token 并踢掉活跃会话（支持离线执行）
& $NODE22 .\dist\index.js service status     # 查看 Windows 任务计划 / macOS LaunchAgent / Linux systemd --user 状态
& $NODE22 .\dist\index.js service restart    # 重启后台自启 Daemon
& $NODE22 .\dist\index.js service uninstall  # 卸载后台自启服务
```

#### C. Linux 与 WSL2（Windows Gemini 桌面端直连 WSL2 开发环境）

如果你在 **Windows 上运行 Gemini 桌面端**、但代码与开发工具链全部在 **WSL2（Ubuntu / Debian 等）** 或独立 **Linux 服务器**中，可以直接把 `gemini-use` 安装在 WSL2 / Linux 内部，通过 **Tailscale Funnel + 内置 OAuth 2.0 + `systemd --user`** 让 Windows Gemini 桌面端安全直连 WSL2 内的文件、Git、Shell 和本地 Agent：

1. **前置检查（WSL2 推荐）**：
   - 确认 WSL2 已开启 `systemd`（检查 `systemctl --user status`；若未开启，在 WSL2 内将 `[boot]` 与 `systemd=true` 写入 `/etc/wsl.conf`，然后在 Windows PowerShell 执行 `wsl --shutdown` 重启 WSL2）。
   - **Tailscale 复用技巧（WSL2 极简方案）**：只需在 **Windows 宿主机**安装并登录 Tailscale（开启 MagicDNS + Enable HTTPS + ACL `funnel`）即可，无需在 WSL2 里重复安装！因为 WSL2 默认开启 `localhostForwarding=true`，`gemini-use remote init` 在 WSL2 内会自动探测并调用 `/mnt/c/Program Files/Tailscale/tailscale.exe`，将 Windows 宿主机的固定域名 `https://<设备名>.<tailnet>.ts.net` 自动转发到 WSL2 的 `127.0.0.1:3847`。纯 Linux 服务器则直接安装 Linux 版 `tailscale`。
2. **在 WSL2 / Linux 内构建并一键初始化**：
   ```bash
   # 确保 Node.js >= 22.13.0、git、rg 已就绪
   npm install && npm run build && npm test
   mkdir -p ~/.config/gemini-use && cp config.example.yaml ~/.config/gemini-use/config.yaml

   # 一键配置 Tailscale Funnel + Hash-Only oauth.db + systemd --user 自启服务
   node ./dist/index.js remote init
   ```
   - `remote init` 会自动生成并启用 `~/.config/systemd/user/gemini-use-daemon.service`（保留当前 `PATH`，确保能找到 `rg` / `nvm` / Agent CLI）。
   - 纯 Linux 无桌面会话建议额外执行 `sudo loginctl enable-linger $USER` 以实现开机自启保活。
3. **开启 5 分钟配对窗口并在 Windows Gemini 桌面端关联**：
   ```bash
   node ./dist/index.js oauth pair
   ```
   将终端打印的 `MCP Server URL` 填入 Windows Gemini 桌面端（**自定义 → 关联应用 → + 自定义**），在浏览器审批页输入 8 位 `Passcode` 即可完成绑定。日常运维同样使用 `oauth status` / `oauth revoke-all` / `service status|restart|uninstall`。

## 配套路由技能（`gemini-use-routing`）

仓库已内置配套的 Agent Skill：[`skills/gemini-use-routing/SKILL.md`](./skills/gemini-use-routing/SKILL.md)，用于指导 Gemini App 根据任务粒度自动决策——单仓直接读写优先原生能力，跨仓、脱离沙箱 Shell、Git 快照/Worktree 与多 Agent 编排走 `gemini-use`。

- **在 Gemini App 中导入**：在 Skills Manager 中导入 `skills/gemini-use-routing/SKILL.md`，或直接让 Gemini 从本仓库导入。
- **跨机或其他 Agent CLI 复用**：将 `skills/gemini-use-routing` 目录复制到 `~/.agents/skills/` 或项目 `.agents/skills/` 下即可。

## 常用环境变量

- `GEMINI_USE_CONFIG`：指定全局 `config.yaml` 路径
- `GEMINI_USE_ROOTS`：工作区根目录白名单（macOS/Linux 用 `:` 分隔，Windows 用 `;` 分隔）
- `GEMINI_USE_ALLOW_ALL`：设为 `true` 或 `1` 放开目录白名单限制
- `GEMINI_USE_STATE_DIR`：SQLite 数据库（`tasks.db` / `oauth.db`）、JSONL 日志与 Worktree 存储目录（默认 `~/.gemini-use/state`）
- `GEMINI_USE_MAX_OUTPUT_CHARS`：单次工具返回最大字符数（默认 `30000`）
- `GEMINI_USE_MODE`：运行模式，`stdio`（默认）、`daemon` 或 `bridge`
- `GEMINI_USE_HOST` / `GEMINI_USE_PORT` / `GEMINI_USE_AUTH_TOKEN`：HTTP Daemon 监听地址与可选静态 Bearer 鉴权
- `GEMINI_USE_DAEMON_URL` / `GEMINI_USE_AUTO_START_DAEMON`：`--bridge` 模式连接的 Daemon 地址及自动拉起开关（默认开启，设为 `false` 关闭）
- `GEMINI_USE_OAUTH` / `GEMINI_USE_PUBLIC_URL` / `GEMINI_USE_OAUTH_REDIRECT_URIS` / `GEMINI_USE_OAUTH_CLIENT_ID` / `GEMINI_USE_OAUTH_CLIENT_SECRET` / `GEMINI_USE_TAILSCALE_BIN`：远程 OAuth 2.0 模式与 Tailscale Funnel 配置项

更完整的架构设计与接口规格请参阅 [`docs/DESIGN.md`](./docs/DESIGN.md)。
