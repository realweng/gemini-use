import { z } from "zod";
import type { GlobalConfig } from "../config/schema.js";
import { AppError } from "../errors.js";
import { buildProxyCallOptionsFromExtra, type McpProxyHub } from "../mcp-proxy/hub.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ProcessRegistry } from "../runtime/process-registry.js";
import { ProgressBridge, type SendProgressFn } from "../runtime/progress-bridge.js";
import type { TaskManager } from "../runtime/task-manager.js";
import type { PathGuard } from "../security/path-guard.js";
import type { ActionTier, PermissionEngine } from "../security/permission-engine.js";
import type { SkillRegistry } from "../skills/registry.js";
import {
  handleAgentListProvidersTool,
  handleAgentRunTool,
  handleAgentStatusTool,
} from "./agent.js";
import { handleFsEdit, handleFsRead } from "./fs.js";
import { handleFsBatchEdit, handleFsReadMany } from "./fs-batch.js";
import { handleRepoGather } from "./gather.js";
import {
  handleGitCheckpoint,
  handleGitDiff,
  handleGitInspect,
  handleGitRollback,
  handleGitStageAndCommit,
  handleGitWorktreeApply,
  handleGitWorktreeCleanup,
  handleGitWorktreeList,
} from "./git.js";
import { handleProcessControl, handleProcessInspect } from "./process.js";
import { handleFsSearch } from "./search.js";
import type { ShellRunner } from "./shell.js";
import { handleSkillInspect, handleSkillRun } from "./skill.js";

export interface ToolCallExtra {
  _meta?: { progressToken?: string | number };
  sendNotification?: unknown;
  signal?: AbortSignal;
  requestId?: string | number;
  sessionId?: string;
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolRegistryContext {
  config: GlobalConfig;
  pathGuard: PathGuard;
  registry: ProviderRegistry;
  taskManager: TaskManager;
  processRegistry: ProcessRegistry;
  skillRegistry: SkillRegistry;
  shellRunner: ShellRunner;
  mcpProxy: McpProxyHub;
}

export interface ToolExecutionContext {
  entryTool: string;
  isReadOnly: boolean;
}

export interface AnyToolDefinition {
  name: string;
  tier: ActionTier;
  exposeInFlat: boolean;
  description: string;
  briefSignature: string;
  schema: z.ZodRawShape;
  strictObjectSchema: z.ZodObject<z.ZodRawShape>;
  annotations: ToolAnnotations;
  effectiveTier?: (parsedArgs: Record<string, unknown>) => ActionTier;
  secondaryTargets?: (parsedArgs: Record<string, unknown>) => string[];
  handler: (
    parsedArgs: Record<string, unknown>,
    extra: ToolCallExtra,
    execCtx: ToolExecutionContext
  ) => Promise<string>;
}

interface TypedToolSpec<T extends z.ZodRawShape> {
  name: string;
  tier: ActionTier;
  exposeInFlat?: boolean;
  description: string;
  briefSignature: string;
  schema: T;
  annotations: ToolAnnotations;
  effectiveTier?: (parsedArgs: z.infer<z.ZodObject<T>>) => ActionTier;
  secondaryTargets?: (parsedArgs: z.infer<z.ZodObject<T>>) => string[];
  handler: (
    parsedArgs: z.infer<z.ZodObject<T>>,
    extra: ToolCallExtra,
    execCtx: ToolExecutionContext
  ) => Promise<string>;
}

export function defineTool<T extends z.ZodRawShape>(spec: TypedToolSpec<T>): AnyToolDefinition {
  const strictObjectSchema = z.object(spec.schema).strict();
  return {
    name: spec.name,
    tier: spec.tier,
    exposeInFlat: spec.exposeInFlat ?? true,
    description: spec.description,
    briefSignature: spec.briefSignature,
    schema: spec.schema,
    strictObjectSchema,
    annotations: spec.annotations,
    effectiveTier: spec.effectiveTier
      ? (args) => spec.effectiveTier!(args as z.infer<z.ZodObject<T>>)
      : undefined,
    secondaryTargets: spec.secondaryTargets
      ? (args) => spec.secondaryTargets!(args as z.infer<z.ZodObject<T>>)
      : undefined,
    handler: (args, extra, execCtx) =>
      spec.handler(args as z.infer<z.ZodObject<T>>, extra, execCtx),
  };
}

export function formatZodValidationError(
  action: string,
  def: AnyToolDefinition,
  err: z.ZodError
): AppError {
  const issues = err.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${field}: ${issue.message}`;
  });
  return new AppError(
    "INVALID_INPUT",
    `Invalid params for action "${action}": ${issues.join("; ")}`,
    {
      action,
      briefSignature: def.briefSignature,
      issues,
      hint: `Call gemini_use_read(action: "describe", params: { action: "${action}" }) for full parameter schema.`,
    }
  );
}

interface DescribedField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  enumValues?: string[];
}

function unwrapZodType(schema: z.ZodTypeAny): { inner: z.ZodTypeAny; required: boolean } {
  let current = schema;
  let required = true;
  while (true) {
    if (current instanceof z.ZodOptional) {
      required = false;
      current = current.unwrap();
    } else if (current instanceof z.ZodDefault) {
      required = false;
      current = current._def.innerType;
    } else {
      break;
    }
  }
  return { inner: current, required };
}

function describeZodTypeName(schema: z.ZodTypeAny): { type: string; enumValues?: string[] } {
  if (schema instanceof z.ZodString) return { type: "string" };
  if (schema instanceof z.ZodNumber) return { type: "number" };
  if (schema instanceof z.ZodBoolean) return { type: "boolean" };
  if (schema instanceof z.ZodEnum) {
    return { type: "enum", enumValues: [...schema.options] };
  }
  if (schema instanceof z.ZodArray) {
    const elem = describeZodTypeName(unwrapZodType(schema.element).inner);
    return { type: `array<${elem.type}>` };
  }
  if (schema instanceof z.ZodRecord) return { type: "object" };
  if (schema instanceof z.ZodObject) return { type: "object" };
  return { type: "unknown" };
}

function describeZodShape(shape: z.ZodRawShape): DescribedField[] {
  const fields: DescribedField[] = [];
  for (const [name, rawField] of Object.entries(shape)) {
    const fieldSchema = rawField as z.ZodTypeAny;
    const { inner, required } = unwrapZodType(fieldSchema);
    const { type, enumValues } = describeZodTypeName(inner);
    const description = fieldSchema.description ?? inner.description;
    fields.push({
      name,
      type,
      required,
      ...(description ? { description } : {}),
      ...(enumValues ? { enumValues } : {}),
    });
  }
  return fields;
}

export function buildDescribePayload(
  defs: readonly AnyToolDefinition[],
  permissionEngine: PermissionEngine,
  targetAction?: string
): string {
  if (!targetAction || targetAction.trim() === "") {
    return JSON.stringify(
      {
        actions: defs.map((d) => {
          const enabled = permissionEngine.isStaticallyAllowed(d.name);
          return enabled
            ? {
                action: d.name,
                tier: d.tier,
                enabled: true,
                signature: d.briefSignature,
              }
            : {
                action: d.name,
                enabled: false,
                reason: "PERMISSION_DENIED",
              };
        }),
      },
      null,
      2
    );
  }

  const normalized = targetAction.trim();
  if (normalized === "describe") {
    return JSON.stringify(
      {
        action: "describe",
        tier: "read",
        enabled: true,
        description: "Return compact action index or full parameter schema for a specific action.",
        briefSignature: "describe({ action? })",
        parameters: [
          {
            name: "action",
            type: "string",
            required: false,
            description: "Target action name to inspect. Omit for compact action index.",
          },
        ],
      },
      null,
      2
    );
  }

  const def = defs.find((d) => d.name === normalized);
  if (!def) {
    throw new AppError("INVALID_INPUT", `Unknown action "${targetAction}" for describe.`, {
      action: targetAction,
    });
  }

  if (!permissionEngine.isStaticallyAllowed(def.name)) {
    return JSON.stringify(
      {
        action: def.name,
        enabled: false,
        reason: "PERMISSION_DENIED",
      },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      action: def.name,
      tier: def.tier,
      enabled: true,
      description: def.description,
      briefSignature: def.briefSignature,
      parameters: describeZodShape(def.schema),
    },
    null,
    2
  );
}

export function createToolRegistry(ctx: ToolRegistryContext): AnyToolDefinition[] {
  const {
    config,
    pathGuard,
    registry,
    taskManager,
    processRegistry,
    skillRegistry,
    shellRunner,
    mcpProxy,
  } = ctx;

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

  return [
    defineTool({
      name: "fs_read",
      tier: "read",
      description:
        "Read a file with line numbers and sha256 (streams >2MB, rejects binary), or list a directory / bounded BFS tree (depth 1-4).",
      briefSignature: "fs_read({ path, start_line?, end_line?, max_lines?, depth?, max_entries? })",
      schema: {
        path: z.string().describe("Absolute path or path relative to primary workspace root."),
        start_line: z.number().int().positive().optional().describe("1-based starting line number."),
        end_line: z.number().int().positive().optional().describe("1-based ending line number (inclusive)."),
        max_lines: z.number().int().positive().optional().describe("Max lines to return (default 250, max 2000)."),
        depth: z.number().int().min(1).max(4).optional().describe("Directory BFS tree depth (default 1, max 4)."),
        max_entries: z.number().int().min(1).max(500).optional().describe("Max tree entries (default 200, max 500)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleFsRead(sharedCtx, args),
    }),

    defineTool({
      name: "fs_edit",
      tier: "write",
      description:
        "Atomically edit a file via exact search-and-replace (supports expected_hash & dry_run) or create/overwrite.",
      briefSignature: "fs_edit({ path, mode?, old_text?, new_text, replace_all?, expected_hash?, dry_run? })",
      schema: {
        path: z.string().describe("Target file path."),
        mode: z.enum(["replace", "create", "overwrite"]).optional().describe("Edit mode (default: replace)."),
        old_text: z.string().optional().describe("Exact non-empty text to replace when mode='replace'."),
        new_text: z.string().describe("Replacement text or full file content."),
        replace_all: z.boolean().optional().describe("Replace all occurrences when mode='replace'."),
        expected_hash: z.string().optional().describe("Optional sha256 from fs_read for optimistic locking."),
        dry_run: z.boolean().optional().describe("Preview compact diff without writing to disk."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleFsEdit(sharedCtx, args),
    }),

    defineTool({
      name: "fs_read_many",
      tier: "read",
      description:
        "Read up to 20 files or directories in a single call with dynamic output budgeting, optional structural outline mode, and sha256 hashes.",
      briefSignature: "fs_read_many({ items: [{ path, mode?, start_line?, end_line?, max_lines? }], mode?, continue_on_error? })",
      schema: {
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleFsReadMany(sharedCtx, args),
    }),

    defineTool({
      name: "fs_batch_edit",
      tier: "write",
      description:
        "Two-phase atomic multi-file edit (up to 30 edits: replace/patch/create/overwrite/delete/rename) with out-of-band Git checkpointing, same-volume LIFO rollback, and optional verify_cmds.",
      briefSignature: "fs_batch_edit({ edits: [{ path, mode?, old_text?, new_text?, patch?, replace_all?, expected_hash?, new_path?, overwrite? }], dry_run?, auto_checkpoint?, checkpoint_workdir?, verify_cmds?, verify_cwd?, verify_session_id?, rollback_on_verify_fail? })",
      schema: {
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
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleFsBatchEdit(batchCtx, args),
    }),

    defineTool({
      name: "repo_gather",
      tier: "read",
      description:
        "One-popup discovery tool: combines Git status/branch, optional ripgrep search, and budgeted outline/full reads for matched or specified files in a single call.",
      briefSignature: "repo_gather({ workdir, query?, paths?, glob?, include_git_status?, include_instructions?, outline_only?, max_files? })",
      schema: {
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleRepoGather(sharedCtx, args),
    }),

    defineTool({
      name: "fs_search",
      tier: "read",
      description:
        "Streaming ripgrep content or filename search with global max_results cap and .gitignore support.",
      briefSignature: "fs_search({ query, path?, mode?, glob?, case_sensitive?, max_results?, max_line_chars? })",
      schema: {
        query: z.string().describe("Regex pattern (content mode) or substring (files mode)."),
        path: z.string().optional().describe("Directory or file to search."),
        mode: z.enum(["content", "files"]).optional().describe("Search mode (default: content)."),
        glob: z.string().optional().describe("Optional ripgrep glob filter, e.g. '*.ts'."),
        case_sensitive: z.boolean().optional().describe("Force case-sensitive matching."),
        max_results: z.number().int().positive().optional().describe("Global max matches (default 50, max 300)."),
        max_line_chars: z.number().int().positive().optional().describe("Clip single line length (default 500)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleFsSearch(sharedCtx, args),
    }),

    defineTool({
      name: "shell_exec",
      tier: "write",
      description:
        "Run a local shell command with per-session persistent cwd, process-group timeout cleanup, and bounded output.",
      briefSignature: "shell_exec({ command, cwd?, session_id?, timeout_ms? })",
      schema: {
        command: z.string().describe("Shell command to execute."),
        cwd: z.string().optional().describe("Optional working directory override."),
        session_id: z.string().optional().describe("Session key for persistent cwd (default: 'default')."),
        timeout_ms: z.number().int().positive().optional().describe("Timeout in ms (default 30000, max 300000)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (args) => shellRunner.exec(args),
    }),

    defineTool({
      name: "shell_batch",
      tier: "write",
      description:
        "Run an ordered sequence of up to 10 shell commands under one confirmation with shared persistent cwd and stop-on-error semantics.",
      briefSignature: "shell_batch({ commands, cwd?, session_id?, stop_on_error?, timeout_ms? })",
      schema: {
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
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (args) => shellRunner.execBatch(args),
    }),

    defineTool({
      name: "git_diff",
      tier: "read",
      description: "Show concise git status, diff --stat, and bounded unified diff for a repository.",
      briefSignature: "git_diff({ workdir, base?, staged? })",
      schema: {
        workdir: z.string().describe("Repository path."),
        base: z.string().optional().describe("Optional base ref to diff against (e.g. HEAD~1, main)."),
        staged: z.boolean().optional().describe("Show staged diff (--staged)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleGitDiff(sharedCtx, args),
    }),

    defineTool({
      name: "git_inspect",
      tier: "read",
      description:
        "Single read-only Git snapshot returning current branch, status --short, recent log --oneline, diff --stat, and bounded diff (excluding lockfiles by default).",
      briefSignature: "git_inspect({ workdir, include_diff?, staged?, base?, commit?, log_count?, paths?, exclude_lockfiles? })",
      schema: {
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleGitInspect(sharedCtx, args),
    }),

    defineTool({
      name: "git_stage_and_commit",
      tier: "write",
      description:
        "Structured local Git write: optionally create a branch, stage specified paths (or all), and create a local commit in one confirmation (no push/force/reset).",
      briefSignature: "git_stage_and_commit({ workdir, paths?, all?, message, create_branch? })",
      schema: {
        workdir: z.string().describe("Repository path."),
        paths: z.array(z.string().min(1)).optional().describe("Relative file/directory paths to stage."),
        all: z.boolean().optional().describe("Stage all tracked and untracked changes (git add -A)."),
        message: z.string().min(1).describe("Commit message."),
        create_branch: z.string().optional().describe("Optional new branch name to create and switch to before committing."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleGitStageAndCommit(sharedCtx, args),
    }),

    defineTool({
      name: "git_checkpoint",
      tier: "write",
      description:
        "Create a non-destructive Git checkpoint capturing tracked and untracked files without touching the stash stack.",
      briefSignature: "git_checkpoint({ workdir, label? })",
      schema: {
        workdir: z.string().describe("Repository path."),
        label: z.string().optional().describe("Optional label for the checkpoint."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleGitCheckpoint(sharedCtx, args),
    }),

    defineTool({
      name: "git_rollback",
      tier: "write",
      description:
        "Restore a repository to a prior git_checkpoint while preserving ignored files like .env.",
      briefSignature: "git_rollback({ workdir, checkpoint_id, clean_new_untracked?, delete_ref? })",
      schema: {
        workdir: z.string().describe("Repository path."),
        checkpoint_id: z.string().describe("Checkpoint ID returned by git_checkpoint or agent_run."),
        clean_new_untracked: z.boolean().optional().describe("Remove untracked files created after checkpoint (default: true)."),
        delete_ref: z.boolean().optional().describe("Delete checkpoint ref after rollback (default: false)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleGitRollback(sharedCtx, args),
    }),

    defineTool({
      name: "git_worktree_list",
      tier: "read",
      description: "List all Git worktrees (including isolated parallel agent worktrees) for a repository.",
      briefSignature: "git_worktree_list({ workdir })",
      schema: {
        workdir: z.string().describe("Repository path."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleGitWorktreeList(sharedCtx, args),
    }),

    defineTool({
      name: "git_worktree_apply",
      tier: "write",
      description:
        "Commit dirty changes in an isolated agent worktree branch and merge it into the main repository.",
      briefSignature: "git_worktree_apply({ workdir, target, cleanup? })",
      schema: {
        workdir: z.string().describe("Main repository path."),
        target: z.string().describe("Task ID or worktree branch name (e.g. 'claude-1a2b3c4d' or 'gemini-use/wt/...')."),
        cleanup: z.boolean().optional().describe("Remove worktree and branch after successful merge (default: false)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleGitWorktreeApply(sharedCtx, args),
    }),

    defineTool({
      name: "git_worktree_cleanup",
      tier: "write",
      description: "Remove an isolated agent worktree and optionally delete its branch.",
      briefSignature: "git_worktree_cleanup({ workdir, target, delete_branch?, force? })",
      schema: {
        workdir: z.string().describe("Main repository path."),
        target: z.string().describe("Task ID, worktree path, or branch name."),
        delete_branch: z.boolean().optional().describe("Delete the worktree branch (default: true)."),
        force: z.boolean().optional().describe("Force removal even with uncommitted changes (default: true)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleGitWorktreeCleanup(sharedCtx, args),
    }),

    defineTool({
      name: "agent_run",
      tier: "write",
      description:
        "Delegate a coding task to any configured CLI/HTTP/ACP provider with checkpoint or worktree isolation and MCP progress streaming.",
      briefSignature: "agent_run({ provider?, engine?, prompt, workdir, async?, session_id?, extra_args?, isolation?, timeout_ms? })",
      schema: {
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
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: async (args, extra) => {
        const isSync = args.async === false;
        const progressToken = extra?._meta?.progressToken;
        const bridge =
          isSync && progressToken !== undefined && typeof extra?.sendNotification === "function"
            ? new ProgressBridge({
                progressToken,
                sendNotification: extra.sendNotification as SendProgressFn,
              })
            : null;
        if (bridge) {
          bridge.startHeartbeat(15_000);
        }
        try {
          return await handleAgentRunTool(agentCtx, args, {
            signal: extra?.signal,
            onEvent: bridge ? (ev) => bridge.handleEvent(ev) : undefined,
          });
        } finally {
          bridge?.stop();
        }
      },
    }),

    defineTool({
      name: "agent_status",
      tier: "read",
      description:
        "Inspect persisted agent task status, incremental JSONL logs, git status, optionally wait for completion (wait_ms), or cancel a running task.",
      briefSignature: "agent_status({ task_id?, offset_line?, tail_lines?, cancel?, wait_ms? })",
      schema: {
        task_id: z.string().optional().describe("Task ID returned by agent_run. Omit to list recent tasks."),
        offset_line: z.number().int().min(0).optional().describe("0-based JSONL line cursor for incremental polling."),
        tail_lines: z.number().int().positive().optional().describe("Trailing JSONL lines to show (default 80)."),
        cancel: z.boolean().optional().describe("Set true to terminate a running task."),
        wait_ms: z
          .number()
          .int()
          .min(0)
          .max(300_000)
          .optional()
          .describe("Wait up to N ms for completion with live progress (default 0; recommended 45000). Requires task_id; incompatible with cancel=true."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      effectiveTier: (args) => (args.cancel === true ? "write" : "read"),
      handler: async (args, extra) => {
        const shouldWait = typeof args.wait_ms === "number" && args.wait_ms > 0;
        const progressToken = extra?._meta?.progressToken;
        const bridge =
          shouldWait && progressToken !== undefined && typeof extra?.sendNotification === "function"
            ? new ProgressBridge({
                progressToken,
                sendNotification: extra.sendNotification as SendProgressFn,
              })
            : null;
        if (bridge) {
          const label = args.task_id ?? "agent";
          bridge.startHeartbeat(15_000, (elapsedMs) => {
            const sec = Math.max(1, Math.round(elapsedMs / 1000));
            return `Waiting on ${label} (${sec}s elapsed)...`;
          });
        }
        try {
          return await handleAgentStatusTool(agentCtx, args, {
            signal: extra?.signal,
            onEvent: bridge ? (ev) => bridge.handleEvent(ev) : undefined,
          });
        } finally {
          bridge?.stop();
        }
      },
    }),

    defineTool({
      name: "agent_cancel",
      tier: "write",
      exposeInFlat: false,
      description: "Terminate a running background agent task by task_id.",
      briefSignature: "agent_cancel({ task_id })",
      schema: {
        task_id: z.string().min(1).describe("Task ID returned by agent_run to cancel."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: (args) => handleAgentStatusTool(agentCtx, { task_id: args.task_id, cancel: true }),
    }),

    defineTool({
      name: "agent_list_providers",
      tier: "read",
      description: "List all registered CLI/HTTP/ACP agent providers and optionally run health checks.",
      briefSignature: "agent_list_providers({ check_health? })",
      schema: {
        check_health: z.boolean().optional().describe("Probe binary availability or HTTP reachability (default: false)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => handleAgentListProvidersTool(agentCtx, args),
    }),

    defineTool({
      name: "mcp_proxy_status",
      tier: "read",
      description:
        "Inspect connected downstream MCP servers and their namespaced tools, or reconnect with refresh=true.",
      briefSignature: "mcp_proxy_status({ refresh? })",
      schema: {
        refresh: z.boolean().optional().describe("Reconnect all downstream MCP servers and re-discover tools (default: false)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      effectiveTier: (args) => (args.refresh === true ? "write" : "read"),
      handler: async (args) => {
        const status = args.refresh ? await mcpProxy.connectAll() : mcpProxy.getStatus();
        return JSON.stringify({ mcpServers: status }, null, 2);
      },
    }),

    defineTool({
      name: "mcp_proxy_call",
      tier: "write",
      description:
        "Invoke a downstream MCP tool by its namespaced name (<serverId>__<toolName>) with unified audit logging.",
      briefSignature: "mcp_proxy_call({ tool, arguments? })",
      schema: {
        tool: z.string().describe("Namespaced downstream tool name, e.g. 'github__list_issues'."),
        arguments: z.record(z.unknown()).optional().describe("JSON arguments object forwarded to the downstream tool."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      secondaryTargets: (args) => (typeof args.tool === "string" ? [args.tool] : []),
      handler: (args, extra) =>
        mcpProxy.callTool(args.tool, args.arguments ?? {}, buildProxyCallOptionsFromExtra(extra)),
    }),

    defineTool({
      name: "process_inspect",
      tier: "read",
      description:
        "Read-only inspection of managed background processes: list, loopback health status, or incremental disk logs.",
      briefSignature: "process_inspect({ action: 'list'|'status'|'logs', id?, health_check?, cursor?, tail_lines?, max_chars?, raw? })",
      schema: {
        action: z.enum(["list", "status", "logs"]).describe("Action: list, status, or logs."),
        id: z.string().optional().describe("Process ID (required for status/logs)."),
        health_check: z.string().optional().describe("Optional loopback probe override (tcp:<port> or http://localhost:<port>/path)."),
        cursor: z.string().optional().describe("Log cursor '<generation>:<offset>' from prior logs call."),
        tail_lines: z.number().int().min(1).max(300).optional().describe("Max trailing lines (default 80, max 300)."),
        max_chars: z.number().int().min(500).max(8000).optional().describe("Max log chars (default 8000)."),
        raw: z.boolean().optional().describe("Keep raw ANSI codes (default: false)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args, _extra, execCtx) => {
        const strictReadOnly = execCtx.entryTool === "gemini_use_read" || execCtx.isReadOnly;
        return handleProcessInspect({ processRegistry }, args, {
          refreshIdleTtl: !strictReadOnly,
          allowHealthOverride: !strictReadOnly,
        });
      },
    }),

    defineTool({
      name: "process_control",
      tier: "write",
      description:
        "Start, stop, or restart a long-running background process (e.g. dev server) with 1h idle TTL and loopback readiness probe.",
      briefSignature: "process_control({ action: 'start'|'stop'|'restart', id, command?, args?, cwd?, health_check?, ready_timeout_ms? })",
      schema: {
        action: z.enum(["start", "stop", "restart"]).describe("Action: start, stop, or restart."),
        id: z.string().describe("Process ID (alphanumeric, . _ -; max 64 chars)."),
        command: z.string().optional().describe("Command or executable to run (required for start)."),
        args: z.array(z.string()).optional().describe("Optional argv array (runs shell-free when set)."),
        cwd: z.string().optional().describe("Working directory inside allowedRoots."),
        health_check: z.string().optional().describe("Loopback readiness probe (tcp:<port> or http://localhost:<port>/path)."),
        ready_timeout_ms: z.number().int().min(1000).max(60000).optional().describe("Readiness timeout ms (default 15000, max 60000)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (args) => handleProcessControl({ processRegistry }, args),
    }),

    defineTool({
      name: "skill_inspect",
      tier: "read",
      description:
        "Read-only discovery and paginated reading of local ~/.agents skills (skips .disabled-*, supports @scope and TOC).",
      briefSignature: "skill_inspect({ action: 'list'|'read', query?, scope?, limit?, skill?, file?, section?, offset?, read_limit? })",
      schema: {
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) =>
        handleSkillInspect({ skillRegistry, pathGuard, headRatio: config.runtime.headRatio }, args),
    }),

    defineTool({
      name: "skill_run",
      tier: "write",
      description:
        "Execute a script inside a local ~/.agents skill's scripts/ directory via shell-free execFile with env sanitization.",
      briefSignature: "skill_run({ skill, script, args?, cwd?, timeout_ms? })",
      schema: {
        skill: z.string().describe("Skill ID (from skill_inspect list)."),
        script: z.string().describe("Script path relative to <skillDir>/scripts/."),
        args: z.array(z.string()).optional().describe("Command-line arguments passed to the script."),
        cwd: z.string().optional().describe("Working directory inside allowedRoots."),
        timeout_ms: z.number().int().min(1000).max(300000).optional().describe("Timeout ms (default 30000, max 300000)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: (args) =>
        handleSkillRun({ skillRegistry, pathGuard, headRatio: config.runtime.headRatio }, args),
    }),
  ];
}
