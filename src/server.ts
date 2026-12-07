import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadGlobalConfig } from "./config/loader.js";
import type { GlobalConfig } from "./config/schema.js";
import { toMcpError, toMcpOk } from "./errors.js";
import { McpProxyHub } from "./mcp-proxy/hub.js";
import { ProviderRegistry } from "./providers/registry.js";
import { ProgressBridge, type SendProgressFn } from "./runtime/progress-bridge.js";
import { TaskManager } from "./runtime/task-manager.js";
import { PathGuard } from "./security/path-guard.js";
import {
  handleAgentListProvidersTool,
  handleAgentRunTool,
  handleAgentStatusTool,
} from "./tools/agent.js";
import { handleFsEdit, handleFsRead } from "./tools/fs.js";
import {
  handleGitCheckpoint,
  handleGitDiff,
  handleGitRollback,
  handleGitWorktreeApply,
  handleGitWorktreeCleanup,
  handleGitWorktreeList,
} from "./tools/git.js";
import { handleFsSearch } from "./tools/search.js";
import { ShellRunner } from "./tools/shell.js";

export interface RuntimeCore {
  config: GlobalConfig;
  pathGuard: PathGuard;
  registry: ProviderRegistry;
  taskManager: TaskManager;
  shellRunner: ShellRunner;
  mcpProxy: McpProxyHub;
}

export interface RuntimeServerBundle extends RuntimeCore {
  server: McpServer;
}

export function createRuntimeCore(config = loadGlobalConfig()): RuntimeCore {
  const pathGuard = new PathGuard(config.security.allowedRoots, config.security.allowAllPaths);
  const registry = new ProviderRegistry(config.providers, pathGuard);
  const taskManager = new TaskManager(config, registry);
  const shellRunner = new ShellRunner({
    pathGuard,
    maxOutputChars: config.runtime.maxOutputChars,
    headRatio: config.runtime.headRatio,
    sessionStore: taskManager.getStore(),
  });
  const mcpProxy = new McpProxyHub(config.mcpServers);
  return { config, pathGuard, registry, taskManager, shellRunner, mcpProxy };
}

export function createMcpServerForRuntime(core: RuntimeCore): McpServer {
  const { config, pathGuard, registry, taskManager, shellRunner, mcpProxy } = core;
  const sharedCtx = {
    pathGuard,
    maxOutputChars: config.runtime.maxOutputChars,
    headRatio: config.runtime.headRatio,
  };
  const agentCtx = { config, pathGuard, registry, taskManager };

  const server = new McpServer({
    name: config.serverName,
    version: config.serverVersion,
  });

  server.tool(
    "fs_read",
    "Read a file with line numbers and sha256 (streams >2MB files, rejects binary), or list a directory.",
    {
      path: z.string().describe("Absolute path or path relative to primary workspace root."),
      start_line: z.number().int().positive().optional().describe("1-based starting line number."),
      end_line: z.number().int().positive().optional().describe("1-based ending line number (inclusive)."),
      max_lines: z.number().int().positive().optional().describe("Max lines to return (default 250, max 2000)."),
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
