import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadGlobalConfig } from "./config/loader.js";
import type { GlobalConfig } from "./config/schema.js";
import { toMcpError, toMcpOk } from "./errors.js";
import { McpProxyHub } from "./mcp-proxy/hub.js";
import { ProviderRegistry } from "./providers/registry.js";
import { ProcessRegistry } from "./runtime/process-registry.js";
import { ProgressBridge, type SendProgressFn } from "./runtime/progress-bridge.js";
import { TaskManager } from "./runtime/task-manager.js";
import { PathGuard } from "./security/path-guard.js";
import { SkillRegistry } from "./skills/registry.js";
import {
  handleAgentListProvidersTool,
  handleAgentRunTool,
  handleAgentStatusTool,
} from "./tools/agent.js";
import { handleFsEdit, handleFsRead } from "./tools/fs.js";
import { handleFsBatchEdit, handleFsReadMany } from "./tools/fs-batch.js";
import { handleRepoGather } from "./tools/gather.js";
import {
  handleGitCheckpoint,
  handleGitDiff,
  handleGitInspect,
  handleGitRollback,
  handleGitStageAndCommit,
  handleGitWorktreeApply,
  handleGitWorktreeCleanup,
  handleGitWorktreeList,
} from "./tools/git.js";
import { handleProcessControl, handleProcessInspect } from "./tools/process.js";
import { handleFsSearch } from "./tools/search.js";
import { ShellRunner } from "./tools/shell.js";
import { handleSkillInspect, handleSkillRun } from "./tools/skill.js";

export interface RuntimeCore {
  config: GlobalConfig;
  pathGuard: PathGuard;
  registry: ProviderRegistry;
  taskManager: TaskManager;
  processRegistry: ProcessRegistry;
  skillRegistry: SkillRegistry;
  shellRunner: ShellRunner;
  mcpProxy: McpProxyHub;
}

export interface RuntimeServerBundle extends RuntimeCore {
  server: McpServer;
}

export function createRuntimeCore(
  config = loadGlobalConfig(),
  options: { isDaemonMode?: boolean } = {}
): RuntimeCore {
  const pathGuard = new PathGuard(config.security.allowedRoots, config.security.allowAllPaths);
  const registry = new ProviderRegistry(config.providers, pathGuard);
  const taskManager = new TaskManager(config, registry);
  const processRegistry = new ProcessRegistry({
    store: taskManager.getStore(),
    pathGuard,
    stateDir: config.runtime.stateDir,
    isDaemonMode: options.isDaemonMode ?? false,
    defaultIdleTtlMinutes: config.processes.defaultIdleTtlMinutes,
    maxConcurrent: config.processes.maxConcurrent,
    logMaxBytes: config.processes.logMaxBytes,
  });
  const skillRegistry = new SkillRegistry({
    roots: config.skills.roots,
    maxListEntries: config.skills.maxListEntries,
    readMaxChars: config.skills.readMaxChars,
  });
  const shellRunner = new ShellRunner({
    pathGuard,
    maxOutputChars: config.runtime.maxOutputChars,
    headRatio: config.runtime.headRatio,
    sessionStore: taskManager.getStore(),
  });
  const mcpProxy = new McpProxyHub(config.mcpServers);
  return {
    config,
    pathGuard,
    registry,
    taskManager,
    processRegistry,
    skillRegistry,
    shellRunner,
    mcpProxy,
  };
}

export function createMcpServerForRuntime(core: RuntimeCore): McpServer {
  const {
    config,
    pathGuard,
    registry,
    taskManager,
    processRegistry,
    skillRegistry,
    shellRunner,
    mcpProxy,
  } = core;
  const sharedCtx = {
    pathGuard,
    maxOutputChars: config.runtime.maxOutputChars,
    headRatio: config.runtime.headRatio,
  };
  const batchCtx = {
    ...sharedCtx,
    stateDir: config.runtime.stateDir,
    shellRunner,
  };
  const agentCtx = { config, pathGuard, registry, taskManager };

  const server = new McpServer({
    name: config.serverName,
    version: config.serverVersion,
  });

  server.tool(
    "fs_read",
    "Read a file with line numbers and sha256 (streams >2MB, rejects binary), or list a directory / bounded BFS tree (depth 1-4).",
    {
      path: z.string().describe("Absolute path or path relative to primary workspace root."),
      start_line: z.number().int().positive().optional().describe("1-based starting line number."),
      end_line: z.number().int().positive().optional().describe("1-based ending line number (inclusive)."),
      max_lines: z.number().int().positive().optional().describe("Max lines to return (default 250, max 2000)."),
      depth: z.number().int().min(1).max(4).optional().describe("Directory BFS tree depth (default 1, max 4)."),
      max_entries: z.number().int().min(1).max(500).optional().describe("Max tree entries (default 200, max 500)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleFsRead(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "fs_edit",
    "Atomically edit a file via exact search-and-replace (supports expected_hash & dry_run) or create/overwrite.",
    {
      path: z.string().describe("Target file path."),
      mode: z.enum(["replace", "create", "overwrite"]).optional().describe("Edit mode (default: replace)."),
      old_text: z.string().optional().describe("Exact non-empty text to replace when mode='replace'."),
      new_text: z.string().describe("Replacement text or full file content."),
      replace_all: z.boolean().optional().describe("Replace all occurrences when mode='replace'."),
      expected_hash: z.string().optional().describe("Optional sha256 from fs_read for optimistic locking."),
      dry_run: z.boolean().optional().describe("Preview compact diff without writing to disk."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleFsEdit(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "fs_read_many",
    "Read up to 20 files or directories in a single call with dynamic output budgeting, optional structural outline mode, and sha256 hashes.",
    {
      items: z
        .array(
          z.object({
            path: z.string().describe("Absolute path or path relative to primary workspace root."),
            mode: z.enum(["full", "outline"]).optional().describe("Override read mode for this item."),
            start_line: z.number().int().positive().optional().describe("1-based starting line number."),
            end_line: z.number().int().positive().optional().describe("1-based ending line number (inclusive)."),
            max_lines: z.number().int().positive().optional().describe("Max lines to return (default 250, max 2000)."),
          })
        )
        .min(1)
        .max(20)
        .describe("List of files/directories to read in one call."),
      mode: z.enum(["full", "outline"]).optional().describe("Default read mode: 'full' (default) or 'outline' (top-level symbols + line numbers)."),
      continue_on_error: z
        .boolean()
        .optional()
        .describe("Continue reading remaining items if one fails (default: true)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleFsReadMany(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "fs_batch_edit",
    "Two-phase atomic multi-file edit (up to 30 edits: replace/patch/create/overwrite/delete/rename) with out-of-band Git checkpointing, same-volume LIFO rollback, and optional verify_cmds.",
    {
      edits: z
        .array(
          z.object({
            path: z.string().describe("Target file path."),
            mode: z
              .enum(["replace", "create", "overwrite", "patch", "delete", "rename"])
              .optional()
              .describe("Edit mode (default: replace)."),
            old_text: z.string().optional().describe("Exact non-empty text to replace when mode='replace'."),
            new_text: z.string().optional().describe("Replacement text, full file content, or unified diff when mode='patch'."),
            patch: z.string().optional().describe("Unified diff hunks (@@ -line +line @@) when mode='patch'."),
            replace_all: z.boolean().optional().describe("Replace all occurrences when mode='replace'."),
            expected_hash: z.string().optional().describe("Optional sha256 from fs_read/fs_read_many for optimistic locking."),
            new_path: z.string().optional().describe("Destination file path when mode='rename'."),
            overwrite: z.boolean().optional().describe("Allow overwriting destination on mode='rename' (default: false)."),
          })
        )
        .min(1)
        .max(30)
        .describe("Ordered list of file edits to validate in memory before committing."),
      dry_run: z.boolean().optional().describe("Preview compact diffs without modifying disk (default: false)."),
      auto_checkpoint: z
        .boolean()
        .optional()
        .describe("Automatically snapshot affected Git repos out-of-band before writing (default: true)."),
      checkpoint_workdir: z
        .string()
        .optional()
        .describe("Optional explicit Git repo path; enforces all edits stay inside this repo."),
      verify_cmds: z
        .array(z.string().min(1))
        .max(5)
        .optional()
        .describe("Optional verification commands (e.g. ['npm run build', 'npm test']) executed inline after commit."),
      verify_cwd: z.string().optional().describe("Optional working directory for verify_cmds."),
      verify_session_id: z.string().optional().describe("Optional shell session_id for verify_cmds."),
      rollback_on_verify_fail: z
        .boolean()
        .optional()
        .describe("Automatically roll back written files if verify_cmds fail (default: false)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleFsBatchEdit(batchCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "repo_gather",
    "One-popup discovery tool: combines Git status/branch, optional ripgrep search, and budgeted outline/full reads for matched or specified files in a single call.",
    {
      workdir: z.string().describe("Target directory or Git repository path."),
      query: z.string().optional().describe("Optional ripgrep regex pattern to locate relevant files."),
      paths: z.array(z.string().min(1)).optional().describe("Optional explicit file paths to include."),
      glob: z.string().optional().describe("Optional ripgrep glob filter, e.g. '*.ts'."),
      include_git_status: z.boolean().optional().describe("Include Git branch/status/recent log (default: true)."),
      include_instructions: z
        .enum(["inline", "none"])
        .optional()
        .describe("Auto-read primary repo instruction file wrapped as untrusted (default: 'inline')."),
      outline_only: z.boolean().optional().describe("Read structural outlines instead of full files (default: true)."),
      max_files: z.number().int().min(1).max(20).optional().describe("Max files to read (default: 8, max: 20)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleRepoGather(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "fs_search",
    "Streaming ripgrep content or filename search with global max_results cap and .gitignore support.",
    {
      query: z.string().describe("Regex pattern (content mode) or substring (files mode)."),
      path: z.string().optional().describe("Directory or file to search."),
      mode: z.enum(["content", "files"]).optional().describe("Search mode (default: content)."),
      glob: z.string().optional().describe("Optional ripgrep glob filter, e.g. '*.ts'."),
      case_sensitive: z.boolean().optional().describe("Force case-sensitive matching."),
      max_results: z.number().int().positive().optional().describe("Global max matches (default 50, max 300)."),
      max_line_chars: z.number().int().positive().optional().describe("Clip single line length (default 500)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleFsSearch(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "shell_exec",
    "Run a local shell command with per-session persistent cwd, process-group timeout cleanup, and bounded output.",
    {
      command: z.string().describe("Shell command to execute."),
      cwd: z.string().optional().describe("Optional working directory override."),
      session_id: z.string().optional().describe("Session key for persistent cwd (default: 'default')."),
      timeout_ms: z.number().int().positive().optional().describe("Timeout in ms (default 30000, max 300000)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (args) => {
      try {
        return toMcpOk(await shellRunner.exec(args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "shell_batch",
    "Run an ordered sequence of up to 10 shell commands under one confirmation with shared persistent cwd and stop-on-error semantics.",
    {
      commands: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe("Ordered list of shell commands to execute sequentially."),
      cwd: z.string().optional().describe("Optional initial working directory for the first command."),
      session_id: z.string().optional().describe("Session key for persistent cwd (default: 'default')."),
      stop_on_error: z
        .boolean()
        .optional()
        .describe("Stop immediately on the first non-zero exit code (default: true)."),
      timeout_ms: z.number().int().positive().optional().describe("Per-command timeout in ms (default 30000, max 300000)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (args) => {
      try {
        return toMcpOk(await shellRunner.execBatch(args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_diff",
    "Show concise git status, diff --stat, and bounded unified diff for a repository.",
    {
      workdir: z.string().describe("Repository path."),
      base: z.string().optional().describe("Optional base ref to diff against (e.g. HEAD~1, main)."),
      staged: z.boolean().optional().describe("Show staged diff (--staged)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitDiff(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_inspect",
    "Single read-only Git snapshot returning current branch, status --short, recent log --oneline, diff --stat, and bounded diff (excluding lockfiles by default).",
    {
      workdir: z.string().describe("Repository path."),
      include_diff: z.boolean().optional().describe("Include unified diff output (default: true)."),
      staged: z.boolean().optional().describe("Show staged diff only (--staged). Mutually exclusive with base/commit."),
      base: z.string().optional().describe("Optional base revision to diff against (e.g. HEAD~1, main)."),
      commit: z.string().optional().describe("Inspect a single commit via git show (mutually exclusive with staged/base)."),
      log_count: z.number().int().min(0).max(30).optional().describe("Number of recent commits to show (default: 5, max: 30)."),
      paths: z.array(z.string().min(1)).optional().describe("Optional pathspec filters for diff."),
      exclude_lockfiles: z
        .boolean()
        .optional()
        .describe("Exclude common lockfiles from diff output (default: true)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitInspect(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_stage_and_commit",
    "Structured local Git write: optionally create a branch, stage specified paths (or all), and create a local commit in one confirmation (no push/force/reset).",
    {
      workdir: z.string().describe("Repository path."),
      paths: z.array(z.string().min(1)).optional().describe("Relative file/directory paths to stage."),
      all: z.boolean().optional().describe("Stage all tracked and untracked changes (git add -A)."),
      message: z.string().min(1).describe("Commit message."),
      create_branch: z.string().optional().describe("Optional new branch name to create and switch to before committing."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitStageAndCommit(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_checkpoint",
    "Create a non-destructive Git checkpoint capturing tracked and untracked files without touching the stash stack.",
    {
      workdir: z.string().describe("Repository path."),
      label: z.string().optional().describe("Optional label for the checkpoint."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitCheckpoint(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_rollback",
    "Restore a repository to a prior git_checkpoint while preserving ignored files like .env.",
    {
      workdir: z.string().describe("Repository path."),
      checkpoint_id: z.string().describe("Checkpoint ID returned by git_checkpoint or agent_run."),
      clean_new_untracked: z.boolean().optional().describe("Remove untracked files created after checkpoint (default: true)."),
      delete_ref: z.boolean().optional().describe("Delete checkpoint ref after rollback (default: false)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitRollback(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_worktree_list",
    "List all Git worktrees (including isolated parallel agent worktrees) for a repository.",
    {
      workdir: z.string().describe("Repository path."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitWorktreeList(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_worktree_apply",
    "Commit dirty changes in an isolated agent worktree branch and merge it into the main repository.",
    {
      workdir: z.string().describe("Main repository path."),
      target: z.string().describe("Task ID or worktree branch name (e.g. 'claude-1a2b3c4d' or 'gemini-use/wt/...')."),
      cleanup: z.boolean().optional().describe("Remove worktree and branch after successful merge (default: false)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitWorktreeApply(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "git_worktree_cleanup",
    "Remove an isolated agent worktree and optionally delete its branch.",
    {
      workdir: z.string().describe("Main repository path."),
      target: z.string().describe("Task ID, worktree path, or branch name."),
      delete_branch: z.boolean().optional().describe("Delete the worktree branch (default: true)."),
      force: z.boolean().optional().describe("Force removal even with uncommitted changes (default: true)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleGitWorktreeCleanup(sharedCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "agent_run",
    "Delegate a coding task to any configured CLI/HTTP/ACP provider with checkpoint or worktree isolation and MCP progress streaming.",
    {
      provider: z.string().optional().describe("Registered provider ID (see agent_list_providers)."),
      engine: z.string().optional().describe("Deprecated v0.1.0 alias for provider."),
      prompt: z.string().describe("Self-contained instruction for the coding agent."),
      workdir: z.string().describe("Target repository or directory."),
      async: z.boolean().optional().describe("Run in background and return task_id immediately (default: true)."),
      session_id: z.string().optional().describe("Optional session ID to resume an existing agent conversation."),
      extra_args: z.array(z.string()).optional().describe("Optional extra CLI arguments."),
      isolation: z.enum(["none", "checkpoint", "worktree"]).optional().describe("Isolation mode (default: checkpoint)."),
      timeout_ms: z.number().int().positive().optional().describe("Timeout in ms for sync mode or HTTP calls."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (args, extra) => {
      try {
        const progressToken = extra?._meta?.progressToken;
        const bridge =
          progressToken !== undefined && typeof extra?.sendNotification === "function"
            ? new ProgressBridge({
                progressToken,
                sendNotification: extra.sendNotification as unknown as SendProgressFn,
              })
            : null;

        return toMcpOk(
          await handleAgentRunTool(
            agentCtx,
            args,
            bridge ? (ev) => bridge.handleEvent(ev) : undefined
          )
        );
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "agent_status",
    "Inspect persisted agent task status, incremental JSONL logs, git status, or cancel a running task.",
    {
      task_id: z.string().optional().describe("Task ID returned by agent_run. Omit to list recent tasks."),
      offset_line: z.number().int().min(0).optional().describe("0-based JSONL line cursor for incremental polling."),
      tail_lines: z.number().int().positive().optional().describe("Trailing JSONL lines to show (default 80)."),
      cancel: z.boolean().optional().describe("Set true to terminate a running task."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleAgentStatusTool(agentCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "agent_list_providers",
    "List all registered CLI/HTTP/ACP agent providers and optionally run health checks.",
    {
      check_health: z.boolean().optional().describe("Probe binary availability or HTTP reachability (default: false)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleAgentListProvidersTool(agentCtx, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "mcp_proxy_status",
    "Inspect connected downstream MCP servers and their namespaced tools, or reconnect with refresh=true.",
    {
      refresh: z.boolean().optional().describe("Reconnect all downstream MCP servers and re-discover tools (default: false)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (args) => {
      try {
        const status = args.refresh ? await mcpProxy.connectAll() : mcpProxy.getStatus();
        return toMcpOk(JSON.stringify({ mcpServers: status }, null, 2));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "mcp_proxy_call",
    "Invoke a downstream MCP tool by its namespaced name (<serverId>__<toolName>) with unified audit logging.",
    {
      tool: z.string().describe("Namespaced downstream tool name, e.g. 'github__list_issues'."),
      arguments: z.record(z.unknown()).optional().describe("JSON arguments object forwarded to the downstream tool."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (args) => {
      try {
        return toMcpOk(await mcpProxy.callTool(args.tool, args.arguments ?? {}));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "process_inspect",
    "Read-only inspection of managed background processes: list, loopback health status, or incremental disk logs.",
    {
      action: z.enum(["list", "status", "logs"]).describe("Action: list, status, or logs."),
      id: z.string().optional().describe("Process ID (required for status/logs)."),
      health_check: z.string().optional().describe("Optional loopback probe override (tcp:<port> or http://localhost:<port>/path)."),
      cursor: z.string().optional().describe("Log cursor '<generation>:<offset>' from prior logs call."),
      tail_lines: z.number().int().min(1).max(300).optional().describe("Max trailing lines (default 80, max 300)."),
      max_chars: z.number().int().min(500).max(8000).optional().describe("Max log chars (default 8000)."),
      raw: z.boolean().optional().describe("Keep raw ANSI codes (default: false)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(await handleProcessInspect({ processRegistry }, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "process_control",
    "Start, stop, or restart a long-running background process (e.g. dev server) with 1h idle TTL and loopback readiness probe.",
    {
      action: z.enum(["start", "stop", "restart"]).describe("Action: start, stop, or restart."),
      id: z.string().describe("Process ID (alphanumeric, . _ -; max 64 chars)."),
      command: z.string().optional().describe("Command or executable to run (required for start)."),
      args: z.array(z.string()).optional().describe("Optional argv array (runs shell-free when set)."),
      cwd: z.string().optional().describe("Working directory inside allowedRoots."),
      health_check: z.string().optional().describe("Loopback readiness probe (tcp:<port> or http://localhost:<port>/path)."),
      ready_timeout_ms: z.number().int().min(1000).max(60000).optional().describe("Readiness timeout ms (default 15000, max 60000)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (args) => {
      try {
        return toMcpOk(await handleProcessControl({ processRegistry }, args));
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "skill_inspect",
    "Read-only discovery and paginated reading of local ~/.agents skills (skips .disabled-*, supports @scope and TOC).",
    {
      action: z.enum(["list", "read"]).describe("Action: list or read."),
      query: z.string().optional().describe("Keyword filter for list."),
      scope: z.string().optional().describe("Optional @scope filter (e.g. '@agents')."),
      limit: z.number().int().min(1).max(50).optional().describe("Max list items (default 25, max 50)."),
      skill: z.string().optional().describe("Skill ID to read (required for read)."),
      file: z.string().optional().describe("Relative file inside skill dir (default: SKILL.md)."),
      section: z.string().optional().describe("Markdown heading title to extract."),
      offset: z.number().int().min(0).optional().describe("Char offset for paginated read."),
      read_limit: z.number().int().min(500).max(12000).optional().describe("Max chars to read (default 12000)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      try {
        return toMcpOk(
          await handleSkillInspect(
            { skillRegistry, pathGuard, headRatio: config.runtime.headRatio },
            args
          )
        );
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  server.tool(
    "skill_run",
    "Execute a script inside a local ~/.agents skill's scripts/ directory via shell-free execFile with env sanitization.",
    {
      skill: z.string().describe("Skill ID (from skill_inspect list)."),
      script: z.string().describe("Script path relative to <skillDir>/scripts/."),
      args: z.array(z.string()).optional().describe("Command-line arguments passed to the script."),
      cwd: z.string().optional().describe("Working directory inside allowedRoots."),
      timeout_ms: z.number().int().min(1000).max(300000).optional().describe("Timeout ms (default 30000, max 300000)."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (args) => {
      try {
        return toMcpOk(
          await handleSkillRun(
            { skillRegistry, pathGuard, headRatio: config.runtime.headRatio },
            args
          )
        );
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // Dynamically expose already-discovered downstream tools directly under <serverId>__<toolName>
  for (const proxied of mcpProxy.listProxiedTools()) {
    server.tool(
      proxied.namespacedName,
      proxied.description,
      {
        arguments: z
          .record(z.unknown())
          .optional()
          .describe("Arguments forwarded directly to the downstream MCP tool."),
      },
      { openWorldHint: true },
      async (args) => {
        try {
          return toMcpOk(await mcpProxy.callTool(proxied.namespacedName, args.arguments ?? {}));
        } catch (err) {
          return toMcpError(err);
        }
      }
    );
  }

  return server;
}

export function createGeminiUseServer(config = loadGlobalConfig()): RuntimeServerBundle {
  const core = createRuntimeCore(config);
  const server = createMcpServerForRuntime(core);
  return { ...core, server };
}
