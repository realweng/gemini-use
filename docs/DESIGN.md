# Gemini Use 架构设计文档（P0–P2）

- **状态**：Approved for P0 Implementation（EGM Stage 9 全部 Blocker / Major 已封口）
- **仓库**：`gemini-use`
- **目标版本**：`v0.2.0`（P0） → `v0.3.0`（P1） → `v0.4.0`（P2）
- **运行环境**：Node.js `>= 22.13.0`（本地已验证 `v24.16.0`），macOS / Linux

---

## 1. 背景与已拍板的技术选型

v0.1.0 原型在 EGM 三路 Goldfish 评审与 Stage 9 就绪度复审中暴露出引擎硬编码、路径 symlink 逃逸、无界内存拼接、孤儿进程树泄漏、`fs_edit` 正则 `$` 破坏、`git stash create` 漏未跟踪文件、以及仓库级配置 RCE 等风险。本文档作为 **P0 无歧义编码规格**，同时定义 P1/P2 演进边界。

### 已拍板决策（P0 锁定）
1. **持久化引擎**：采用 Node.js 原生内置 **`node:sqlite`**（`DatabaseSync`），零 C++ 原生编译依赖。启动或文档注明 Node 24 下使用 `node:sqlite`，`@types/node` 升级至 `^22.15.0`（或显式局部声明补充类型）保证 `tsc` 严格模式通过。
2. **配置文件格式**：采用 **`config.yaml`**（引入 `yaml` `^2.7.0`），兼顾多 Provider 声明可读性与强类型 Zod 校验。
3. **P0 完整范围**：一次性落地 P0-1 ～ P0-5（含 `HttpAdapter` 兼容 `t3code`、SQLite 持久化、基于临时索引的 `git_checkpoint`/`git_rollback` 及全模块 Vitest 回归测试），保持单进程 stdio 运行；P1 再升级 Worktree 并发隔离与常驻 Daemon。
4. **`package.json` 依赖变更**：
   - 新增 `dependencies`：`yaml` (`^2.7.0`)
   - 新增 `devDependencies`：`vitest` (`^3.1.0`)
   - 新增 `engines`：`{ "node": ">=22.13.0" }`
   - 新增 `scripts`：`"test": "vitest run"`、`"typecheck": "tsc --noEmit"`

### 非目标（Non-Goals）
- 不构建独立桌面 GUI 或前端仪表盘。
- 不将正则命令黑名单视为 OS 级强沙箱（仅作防误触护栏；强隔离在 P1/P2 通过 Seatbelt / 容器提供）。

---

## 2. 总体架构与目标目录结构

```text
gemini-use/
├── docs/
│   └── DESIGN.md
├── src/
│   ├── index.ts                      # 启动入口（stdio 启动与信号回收注册）
│   ├── server.ts                     # McpServer 实例组装、工具注册与统一错误包装
│   ├── errors.ts                     # 统一错误码枚举与 AppError 结构
│   ├── config/
│   │   ├── schema.ts                 # Zod 配置 Schema（全局配置 + 仓库安全白名单配置）
│   │   └── loader.ts                 # 分层配置加载、深合并、v0.1.0 环境变量映射
│   ├── security/
│   │   ├── path-guard.ts             # realpath 归一化、祖先回溯、根路径特判
│   │   ├── command-guard.ts          # 高危命令护栏 + 非交互 env 注入 + PATH fallback
│   │   └── policy.ts                 # Workspace × Provider 细粒度权限判定 (P1)
│   ├── runtime/
│   │   ├── process-group.ts          # detached 进程组管理、优雅终止、退出清理钩子
│   │   ├── log-stream.ts             # StringDecoder + HeadBuffer(20%)/TailRingBuffer(80%) + JSONL 落盘
│   │   ├── task-store.ts             # node:sqlite DDL、任务 CRUD、TTL 清理、PID 对账
│   │   ├── task-manager.ts           # 任务生命周期、并发上限控制、统一事件派发
│   │   └── progress-bridge.ts        # NormalizedAgentEvent -> MCP progress 桥接 (P1)
│   ├── git/
│   │   ├── checkpoint.ts             # 临时 GIT_INDEX_FILE 安全点创建与原子回滚
│   │   ├── diff.ts                   # 结构化 git diff / status 摘要
│   │   └── worktree.ts               # 并行 Agent 独立 worktree 生命周期 (P1)
│   ├── providers/
│   │   ├── types.ts                  # ProviderManifest / Adapter / NormalizedAgentEvent
│   │   ├── registry.ts               # 动态注册表与健康检查
│   │   ├── parsers/
│   │   │   ├── plain-text.ts         # 纯文本输出解析
│   │   │   └── ndjson.ts             # ndjson-claude / ndjson-codex / ndjson-generic 解析器
│   │   └── adapters/
│   │       ├── cli.ts                # 通用 CLI Adapter（模板渲染 + stdin/arg 模式）
│   │       ├── http.ts               # 通用 HTTP Adapter（兼容 t3code 与 REST 编排器）
│   │       └── acp.ts                # ACP 双向 JSON-RPC Adapter (P2)
│   ├── mcp-proxy/                    # 下游 MCP 聚合网关 (P2)
│   │   ├── hub.ts
│   │   └── namespace.ts
│   ├── transport/                    # 常驻 Daemon 与桥接层 (P1)
│   │   ├── http-server.ts
│   │   └── stdio-bridge.ts
│   └── tools/
│       ├── fs.ts                     # fs_read / fs_edit
│       ├── search.ts                 # fs_search
│       ├── shell.ts                  # shell_exec
│       ├── git.ts                    # git_diff / git_checkpoint / git_rollback
│       └── agent.ts                  # agent_run / agent_status / agent_list_providers
└── tests/
    ├── config/loader.test.ts
    ├── security/path-guard.test.ts
    ├── runtime/log-stream.test.ts
    ├── runtime/task-store.test.ts
    ├── git/checkpoint.test.ts
    ├── tools/fs.test.ts
    ├── tools/search.test.ts
    ├── tools/shell.test.ts
    └── providers/adapters.test.ts
```

---

## 3. 配置分层、合并语义与向后兼容

### 3.1 加载优先级与合并规则
优先级从低到高：`内置默认值 < ~/.config/gemini-use/config.yaml（或 GEMINI_USE_CONFIG 指定路径）< 环境变量（GEMINI_USE_*）`。

- **合并语义**：
  - `runtime` 与 `workspaces` 对象执行**浅/深字段合并**（子字段覆盖默认值）。
  - `providers` 按 provider ID 为粒度整块合并（同名 ID 的字段深合并，未提及的内置 Provider 保留）。
  - 所有数组字段（如 `allowedRoots`、`args`）采用**整体替换**，不做隐式追加。
- **仓库级配置安全边界（消除 RCE）**：
  - 按调用时的 `workdir` 懒加载 `<workdir>/.gemini-use.yaml`（存在则解析）。
  - 使用独立受限 Schema（`RepoConfigSchema`），**仅允许**以下安全字段：`defaultProvider`、`defaultIsolation`、`maxOutputChars`。
  - **严格禁止**仓库级配置覆写 `allowedRoots`、`allowAllPaths`、`stateDir`、`providers.*.command`、`providers.*.baseUrl`、`providers.*.env`（出现未知/敏感键时忽略并记录 stderr 警告）。

### 3.2 v0.1.0 环境变量向后兼容映射表

| v0.1.0 环境变量 | 目标配置路径 | 类型与解析规则 | 默认值 |
| :--- | :--- | :--- | :--- |
| `GEMINI_USE_CONFIG` | 全局配置文件路径 | 字符串路径（展开 `~`） | `~/.config/gemini-use/config.yaml` |
| `GEMINI_USE_ROOTS` | `security.allowedRoots` | 按 `path.delimiter`（`:`）切分并 `realpathSync` | `[~/workspace, process.cwd()]` |
| `GEMINI_USE_ALLOW_ALL` | `security.allowAllPaths` | `true` / `1`（忽略大小写）为 `true` | `false` |
| `GEMINI_USE_MAX_OUTPUT_CHARS` | `runtime.maxOutputChars` | 正整数（`>= 1000`），非法值报错 fail-fast | `30000` |
| `GEMINI_USE_STATE_DIR` | `runtime.stateDir` | 字符串路径（展开 `~`） | `~/.gemini-use/state` |
| `GEMINI_USE_AGY_BIN` | `providers.agy.command` | 字符串路径 | `"agy"` |
| `GEMINI_USE_CLAUDE_BIN` | `providers.claude.command` | 字符串路径 | `"claude"` |
| `GEMINI_USE_CODEX_BIN` | `providers.codex.command` | 字符串路径 | `"codex"` |
| `GEMINI_USE_T3CODE_URL` | `providers.t3code.baseUrl` | 去除末尾 `/` | `""` |
| `GEMINI_USE_T3CODE_DISPATCH_PATH` | `providers.t3code.dispatchPath` | URL 路径 | `"/api/tasks"` |

### 3.3 全局配置示例（`~/.config/gemini-use/config.yaml`）

```yaml
runtime:
  maxOutputChars: 30000
  headRatio: 0.2
  maxConcurrentTasks: 4
  taskTtlHours: 72
  stateDir: "~/.gemini-use/state"

security:
  allowedRoots:
    - "~/workspace"
  allowAllPaths: false

providers:
  agy:
    transport: cli
    command: agy
    args: ["--", "{{prompt}}"]
    promptVia: arg
    parser: plain-text
  claude:
    transport: cli
    command: claude
    args: ["-p", "{{prompt}}", "--output-format", "stream-json"]
    resumeArgs: ["--resume", "{{sessionId}}", "-p", "{{prompt}}", "--output-format", "stream-json"]
    promptVia: arg
    parser: ndjson-claude
  codex:
    transport: cli
    command: codex
    args: ["exec", "--json", "{{prompt}}"]
    promptVia: arg
    parser: ndjson-codex
  kimi:
    transport: cli
    command: kimi
    args: ["--quiet", "-c", "{{prompt}}"]
    promptVia: arg
    parser: plain-text
  t3code:
    transport: http
    baseUrl: "${GEMINI_USE_T3CODE_URL}"
    dispatchPath: "/api/tasks"
    timeoutMs: 30000
```

---

## 4. 统一错误规范与 P0 全部 MCP Tool 契约

### 4.1 统一错误返回格式（`src/errors.ts`）
所有工具失败时统一返回 MCP `isError: true`，文本内容为结构化 JSON，便于模型稳定解析：

```json
{
  "error": {
    "code": "HASH_MISMATCH",
    "message": "File changed since last read.",
    "details": { "current_hash": "a1b2c3..." }
  }
}
```

P0 标准错误码枚举：
`INVALID_INPUT` | `PATH_OUTSIDE_ROOT` | `SYMLINK_ESCAPE` | `NOT_FOUND` | `ALREADY_EXISTS` | `BINARY_FILE` | `HASH_MISMATCH` | `AMBIGUOUS_MATCH` | `COMMAND_BLOCKED` | `RG_NOT_FOUND` | `TIMEOUT` | `PROVIDER_NOT_FOUND` | `CONCURRENCY_LIMIT` | `UNSUPPORTED_ISOLATION` | `NOT_GIT_REPO` | `UNBORN_HEAD` | `CHECKPOINT_NOT_FOUND` | `INTERNAL_ERROR`。

### 4.2 原子文件与检索工具

#### 1. `fs_read`（`readOnlyHint: true`）
- **入参**：
  - `path: string`（必填）
  - `start_line?: number`（1-based，默认 `1`）
  - `end_line?: number`（1-based 闭区间，默认 `start_line + max_lines - 1`）
  - `max_lines?: number`（默认 `250`，上限 `2000`）
- **行为与哈希契约**：
  - 目录：返回排序后的条目列表（无 `sha256`）。
  - 二进制拦截：打开文件抽样前 `8192` 字节，若包含 `\0`（NUL 字节）直接返回 `BINARY_FILE`。
  - **大小阈值分流**：
    - `stat.size <= 2 * 1024 * 1024`（`<= 2MB`）：整文件读入 UTF-8，计算整文件 `sha256`，按行切片返回。
    - `stat.size > 2 * 1024 * 1024`（`> 2MB`）：使用 `readline` 流式读取，读至 `end_line` 即主动关闭文件流，返回 `sha256: null`（明确标注大文件未计算整文件哈希）。
- **返回**：头部元信息（`File: <path> | lines <a>-<b> of <total> | sha256: <hex|null>`）+ 带行号正文，受 `maxOutputChars` 截断。

#### 2. `fs_edit`（`readOnlyHint: false, destructiveHint: false`）
- **入参**：
  - `path: string`（必填）
  - `mode?: "replace" | "create" | "overwrite"`（默认 `"replace"`）
  - `old_text?: string`（`mode="replace"` 必填且 `old_text.length > 0`，否则 `INVALID_INPUT`）
  - `new_text: string`（必填）
  - `replace_all?: boolean`（默认 `false`）
  - `expected_hash?: string`（可选乐观锁，仅 `replace`/`overwrite` 允许；`create` 传入时返回 `INVALID_INPUT`）
  - `dry_run?: boolean`（默认 `false`）
- **行为契约**：
  - 路径经 `path-guard` 实化解析（若目标为指向白名单外的 symlink，直接拒绝 `SYMLINK_ESCAPE`；合法 symlink 解析到其 `realpath` 目标执行原子写入，避免 `rename` 覆盖软链本身）。
  - 若提供 `expected_hash`，读取当前文件并比对整文件 `sha256`；不匹配返回 `HASH_MISMATCH` 且在 `details.current_hash` 返回最新哈希。
  - `mode="replace"`：统计精确命中次数；`0` 次返回 `NOT_FOUND`；`> 1` 次且 `replace_all=false` 返回 `AMBIGUOUS_MATCH`；替换强制使用 `original.replace(old_text, () => new_text)`（或 `split().join()`）杜绝 `$&`/`$$` 语法破坏。
  - `dry_run=true`：不落盘，返回变更前后行号与简明 unified diff 预览。
  - 落盘原子性：`create` 使用 `fs.writeFile(p, content, { flag: "wx" })`（已存在返 `ALREADY_EXISTS`）；`replace`/`overwrite` 写入同目录临时文件 `.gemini-use-<uuid>.tmp` 后执行 `fs.rename` 原子替换，异常时在 `finally` 清理临时文件，返回新文件 `sha256`。

#### 3. `fs_search`（`readOnlyHint: true`）
- **入参**：`query: string`、`path?: string`、`mode?: "content" | "files"`（默认 `"content"`）、`glob?: string`、`case_sensitive?: boolean`、`max_results?: number`（默认 `50`，上限 `300`）、`max_line_chars?: number`（默认 `500`）。
- **行为契约**：
  - 使用 `spawn("rg", args)` 流式逐行读取 stdout（不再使用有 `maxBuffer` 限制的 `execFile`），禁止传 `--max-count`；使用 `--glob=<pattern>` 与 `--` 分隔符。
  - 单行超过 `max_line_chars` 时截断该行末尾防止压缩 JS 撑爆上下文。
  - 全局累计命中达到 `max_results` 时立即设置 `truncated = true` 并终止 `rg` 子进程（吞掉主动 `SIGTERM` 退出码）。
  - 精确区分：`ENOENT` → `RG_NOT_FOUND`；退出码 `1` → 正常返回无匹配；退出码 `>= 2` → 返回 `INTERNAL_ERROR` + stderr。

### 4.3 持久化工作目录 Shell 工具

#### 4. `shell_exec`（`readOnlyHint: false, destructiveHint: true`）
- **入参**：`command: string`、`cwd?: string`、`session_id?: string`（默认 `"default"`）、`timeout_ms?: number`（默认 `30000`，上限 `300000`）。
- **行为契约**：
  - 通过 `command-guard` 检查高危命令护栏（触发直接返 `COMMAND_BLOCKED`）。
  - `cwd` 作用域按 `session_id` 独立隔离于内存 Map；未传 `cwd` 时读取该 `session_id` 缓存或回退到 `allowedRoots[0]`。
  - 改用非登录 shell `/bin/zsh -c`，为每次调用在 `os.tmpdir()` 生成独立临时文件 `gemini-use-cwd-<uuid>`（权限 `0600`），通过环境变量 `__MCP_CWD_FILE` 传入，并在包装脚本首部设置 `trap 'printf "%s" "$PWD" > "$__MCP_CWD_FILE"' EXIT`（确保命令内部 `exit` / `set -e` 也能记录退出前 `$PWD`，且绝不污染 stdout）。
  - 执行完毕在 `finally` 删除临时文件：若文件存在且非空，读出新路径并通过 `path-guard` 校验；若越出白名单或因 `SIGKILL` 未写入，则保留旧 `cwd` 并在输出中提示。
  - 环境变量：`PATH` 保留 `process.env.PATH` 在前，将默认 fallback 路径（`/opt/homebrew/bin:/usr/local/bin:~/.local/bin`）去重后**追加到末尾**；固定注入 `CI=true`、`PAGER=cat`、`GIT_PAGER=cat`、`GIT_TERMINAL_PROMPT=0`。
  - 进程与内存：通过 `process-group` 以 `detached: true` 启动，超时杀整棵进程组；输出走 `HeadBuffer (20%) + TailRingBuffer (80%)`。

### 4.4 Git 安全网工具（独立 3 个工具）

#### 5. `git_diff`（`readOnlyHint: true`）
- **入参**：`workdir: string`、`base?: string`（可选对比 ref，如 `HEAD` 或分支名）、`staged?: boolean`（默认 `false`）。
- **行为**：校验 `workdir` 属于有效 Git 仓库（否则 `NOT_GIT_REPO`），返回 `git status --short` + `git diff --stat` + 受 `maxOutputChars` 截断的 diff 正文。

#### 6. `git_checkpoint`（`readOnlyHint: false, destructiveHint: false`）
- **入参**：`workdir: string`、`label?: string`。
- **无损捕获机制（含 untracked files，不污染 stash/index）**：
  1. 校验 `git rev-parse --is-inside-work-tree`（否则 `NOT_GIT_REPO`）与 `git rev-parse --verify HEAD`（空仓无提交返 `UNBORN_HEAD`）。
  2. 生成 `checkpoint_id`（`cp-<timestamp>-<4hex>`）与临时索引路径 `tmpIdx = os.tmpdir()/gemini-use-idx-<uuid>`。
  3. 仅在子进程 env 中设置 `GIT_INDEX_FILE=tmpIdx` 依次执行：
     - `git read-tree HEAD`
     - `git add -A`（同时捕获已跟踪修改 + 所有未忽略的 untracked files，遵守 `.gitignore`）
     - `tree = git write-tree`
     - `commit = git commit-tree <tree> -p HEAD -m "gemini-use checkpoint: <label>"`
     - `git update-ref refs/gemini-use/checkpoints/<checkpoint_id> <commit>`
  4. `finally` 中删除 `tmpIdx`。无论工作树干净、仅改 tracked、还是仅增 untracked 文件均 100% 稳定生成快照 commit。
- **返回**：`{ checkpoint_id, ref, head_commit, snapshot_commit }`。

#### 7. `git_rollback`（`readOnlyHint: false, destructiveHint: true`）
- **入参**：`workdir: string`、`checkpoint_id: string`、`clean_new_untracked?: boolean`（默认 `true`）、`delete_ref?: boolean`（默认 `false`）。
- **回滚机制**：
  1. 解析 `ref = refs/gemini-use/checkpoints/<checkpoint_id>`（不存在返 `CHECKPOINT_NOT_FOUND`），读取其 `parent_head = git rev-parse <ref>^`。
  2. 执行 `git read-tree --reset -u <ref>` 将工作树和索引还原到快照树。
  3. 若 `clean_new_untracked=true`，执行 `git clean -fd` 清除快照之后新增的未跟踪文件（**不加 `-x`**，严格保留 `.env` 等 `.gitignore` 忽略文件）。
  4. 执行 `git reset --mixed <parent_head>`，使 `HEAD` 与暂存区回到快照时的基线状态，工作树保持快照内容。
  5. 若 `delete_ref=true`，执行 `git update-ref -d <ref>`。

### 4.5 通用 Agent 编排工具

#### 8. `agent_run`（`readOnlyHint: false, destructiveHint: true`）
- **入参**：
  - `provider?: string`（目标 Provider ID，动态查询 `ProviderRegistry`）
  - `engine?: string`（v0.1.0 向后兼容别名；若 `provider` 未传则回退读取 `engine`，两者皆空返 `INVALID_INPUT`）
  - `prompt: string`（必填）
  - `workdir: string`（必填，过 `path-guard`）
  - `async?: boolean`（默认 `true`）
  - `session_id?: string`（可选续聊 ID）
  - `extra_args?: string[]`（可选透传参数，禁止含 NUL 字节）
  - `isolation?: "none" | "checkpoint" | "worktree"`（默认 `"checkpoint"`；P0 传入 `"worktree"` 直接返 `UNSUPPORTED_ISOLATION`）
  - `timeout_ms?: number`
- **并发与隔离**：
  - 活跃 `running` 任务数达到 `runtime.maxConcurrentTasks` 时，**直接拒绝**并返回 `CONCURRENCY_LIMIT`（P0 不做内存排队，避免隐藏积压）。
  - `isolation="checkpoint"` 且 `workdir` 为有效 Git 仓库且有 HEAD 时，启动前自动调用 `git_checkpoint` 并将 `checkpoint_id` 写入任务记录。

#### 9. `agent_status`（`readOnlyHint: true`，传入 `cancel=true` 时执行取消）
- **入参**：`task_id?: string`（省略则列出最近 50 条任务摘要）、`offset_line?: number`（0-based JSONL 行游标，用于增量拉取）、`tail_lines?: number`（默认 `80`，未传 `offset_line` 时生效）、`cancel?: boolean`（默认 `false`，兼容 v0.1.0 取消入口）。
- **日志读取契约**：
  - 若任务仍在内存运行且未传 `offset_line`，直接读取 `HeadBuffer + TailRingBuffer`；
  - 若传入 `offset_line` 或任务已结束/进程已重启，从 `${stateDir}/logs/<task_id>.jsonl` 按行流式读取，返回 `next_offset_line` 供下次增量拉取，任务终态自动附带 `checkpoint_id` 与 `git status --short`。

#### 10. `agent_list_providers`（`readOnlyHint: true`）
- **入参**：`check_health?: boolean`（默认 `false`）。
- **返回**：所有已注册 Provider 的 `id`、`transport`、`capabilities` 及（可选）健康检查结果。

---

## 5. `CliAdapter`、`HttpAdapter` 与持久化规格

### 5.1 `CliAdapter` 参数拼装与解析器规则（`src/providers/adapters/cli.ts`）
- **模板选择**：当请求带 `sessionId` 且 Manifest 定义了 `resumeArgs` 时，使用 `resumeArgs` 替代 `args`；否则使用 `args`。
- **占位符替换**：逐元素替换 `{{prompt}}`、`{{sessionId}}`、`{{workdir}}`，绝不经由 shell 字符串拼接。
- **`extraArgs` 拼装位置**：若 `args` 中存在 `"--"` 分隔符，将 `extraArgs` 插入到 `"--"` **之前**；否则追加到 `args` 末尾（`promptVia: "arg"` 且模板不含 `{{prompt}}` 时，在最终 argv 末尾追加 `["--", prompt]`）。
- **`promptVia: "stdin"`**：启动子进程时设置 `stdio: ["pipe", "pipe", "pipe"]`，写入 UTF-8 `prompt` 后立即调用 `child.stdin.end()`。
- **P0 内置解析器（`src/providers/parsers/`）**：
  - `plain-text`：将 stdout/stderr 行直接发为 `{ type: "output", stream, text }`。
  - `ndjson-claude`：按行 `JSON.parse`，提取 `session_id`、`type === "assistant"` / `tool_use` / `result` 映射为 `NormalizedAgentEvent`；非 JSON 行降级为 `output`。
  - `ndjson-codex`：按行 `JSON.parse`，提取 `thread_id` / `item.completed` / `turn.completed`；非 JSON 行降级为 `output`。
  - `ndjson-generic`：通用 JSON 行解析（兼容常见 `type`/`message`/`session_id` 字段），解析失败降级为 `output`。

### 5.2 `HttpAdapter` P0 契约（`src/providers/adapters/http.ts`）
- 支持在 `baseUrl` 与 `headers` 值中展开 `${ENV_VAR}` 占位符；若 `baseUrl` 为空返回 `INVALID_INPUT`。
- 启动请求：`POST ${baseUrl}${dispatchPath}`，JSON body 为 `{ taskId, workdir, prompt, sessionId, extraArgs }`，强制带 `AbortSignal.timeout(timeoutMs)`。
- 响应校验：非 2xx 映射为 `INTERNAL_ERROR`（携带 HTTP status 与截断响应体）；2xx 解析 JSON 提取可选 `taskId`/`id` 作为 `externalId`，若未配置 `statusPath` 则视为同步/已受理并返回响应正文。

### 5.3 日志缓冲与 `node:sqlite` 持久化（`src/runtime/`）

- **输出缓冲（`src/runtime/log-stream.ts`）**：
  - 使用 `StringDecoder("utf8")` 避免跨 chunk 中文乱码。
  - 内存维护 **`HeadBuffer`（容量 `Math.floor(maxOutputChars * headRatio)`，默认 20%）+ `TailRingBuffer`（容量剩余 80%）**，统一按字符数计量；一旦写满 `HeadBuffer`，后续写入仅滚动更新 `TailRingBuffer` 并累加 `omittedChars`，导出时拼接 `head + "\n... [truncated N chars, full log: <path>] ...\n" + tail`。
  - 同步将每条事件按行追加写入 `${runtime.stateDir}/logs/<taskId>.jsonl`，单行格式：
    ```json
    {"seq":1,"ts":1765000000000,"event":{"type":"output","stream":"stdout","text":"..."}}
    ```
- **SQLite 表结构（`${runtime.stateDir}/tasks.db`）**：
  ```sql
  CREATE TABLE IF NOT EXISTS tasks (
    task_id        TEXT PRIMARY KEY,
    provider_id    TEXT NOT NULL,
    transport      TEXT NOT NULL,
    workdir        TEXT NOT NULL,
    prompt         TEXT NOT NULL,
    status         TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','orphaned')),
    pid            INTEGER,
    pgid           INTEGER,
    process_cmd    TEXT,
    external_id    TEXT,
    session_id     TEXT,
    checkpoint_id  TEXT,
    exit_code      INTEGER,
    log_path       TEXT NOT NULL,
    started_at     INTEGER NOT NULL,
    finished_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_status_started ON tasks(status, started_at DESC);
  ```
- **启动对账与 TTL 清理**：
  - 服务启动时查询所有 `status = 'running'` 的记录：若 `pid` 存在，执行 `process.kill(pid, 0)` 并结合 `ps -p <pid> -o command=` 比对 `process_cmd`（防止 PID 复用误判）；若进程已不存在或不匹配，则将状态更新为 `orphaned` 并写入 `finished_at`。
  - 启动时及每 6 小时清理 `started_at < now - taskTtlHours` 的终态记录，并同步删除对应 `.jsonl` 日志文件。

---

## 6. 安全边界明细（`src/security/`）

1. **`path-guard.ts`**：
   - 初始化时对 `security.allowedRoots` 逐项 `fs.realpathSync`。
   - 目标路径存在时调用 `fs.realpath`；不存在时逐级向上取最近存在的祖先目录 `fs.realpath` 再拼接剩余段。
   - 根路径 `/` 单独判断 `normalizedRoot === path.sep`；在大小写不敏感卷（macOS 默认 APFS）上通过探测根路径大小写敏感性决定是否做 NFC + lowerCase 归一化比对。
2. **`command-guard.ts`**：
   - 保留高危命令防误触正则（涵盖 `rm` 递归强删 `/` 或 `~`、`mkfs`、原始磁盘 `dd`、fork bomb），命中直接抛 `COMMAND_BLOCKED`。
   - 提供 `buildSafeEnv()`：将 `defaultPathEnv`（`/opt/homebrew/bin:/usr/local/bin:~/.local/bin`）去重追加至 `process.env.PATH` 末尾，并注入非交互变量。

---

## 7. P0 / P1 / P2 实施路线与 P0 测试矩阵

- **P0（v0.2.0，当前直接实施）**：
  - `P0-1`：`src/errors.ts`、`src/config/*`、`src/security/*`
  - `P0-2`：`src/tools/fs.ts`、`src/tools/search.ts`、`src/tools/shell.ts`、`src/git/*`、`src/tools/git.ts`
  - `P0-3`：`src/runtime/*`（`process-group`、`log-stream`、`task-store`、`task-manager`）
  - `P0-4`：`src/providers/*`（`registry`、`cli`、`http`、`parsers`）与 `src/tools/agent.ts`、`src/server.ts`、`src/index.ts`
  - `P0-5`：全套 Vitest 测试（`loader`、`path-guard` symlink/根路径、`log-stream` 20/80 截断与中文 UTF-8、`task-store` SQLite 对账、`git/checkpoint` 含 untracked 回滚、`fs` `$&`/乐观锁/原子写、`search` 流式截断、`shell` 独立文件 cwd/进程组清理、`cli`/`http` Fake Adapter 契约测试）。
- **P1（v0.3.0）**：`progress-bridge.ts`（MCP `notifications/progress`）、`git/worktree.ts` 并行隔离、`security/policy.ts` 三维权限、`transport/`（Streamable HTTP Daemon + Stdio Bridge）。
- **P2（v0.4.0）**：`providers/adapters/acp.ts`（ACP 双向协议）、`mcp-proxy/`（下游 MCP 聚合网关与命名空间路由）。
