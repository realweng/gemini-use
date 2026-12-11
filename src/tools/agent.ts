import { loadRepoConfig } from "../config/loader.js";
import type { GlobalConfig, IsolationMode } from "../config/schema.js";
import { AppError } from "../errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { NormalizedAgentEvent } from "../providers/types.js";
import type { TaskManager } from "../runtime/task-manager.js";
import type { PathGuard } from "../security/path-guard.js";

export interface AgentToolsContext {
  config: GlobalConfig;
  pathGuard: PathGuard;
  registry: ProviderRegistry;
  taskManager: TaskManager;
}

export interface AgentRunToolInput {
  provider?: string;
  engine?: string;
  prompt: string;
  workdir: string;
  async?: boolean;
  session_id?: string;
  extra_args?: string[];
  isolation?: IsolationMode;
  timeout_ms?: number;
}

export async function handleAgentRunTool(
  ctx: AgentToolsContext,
  input: AgentRunToolInput,
  extra?: {
    signal?: AbortSignal;
    onEvent?: (ev: NormalizedAgentEvent) => void;
  }
): Promise<string> {
  const workdir = await ctx.pathGuard.resolve(input.workdir);
  const repoCfg = loadRepoConfig(workdir);

  const providerId = input.provider ?? input.engine ?? repoCfg.defaultProvider;
  if (!providerId) {
    throw new AppError(
      "INVALID_INPUT",
      `Missing required "provider" parameter (or deprecated "engine" alias / repo defaultProvider).`
    );
  }

  return ctx.taskManager.run({
    providerId,
    prompt: input.prompt,
    workdir,
    async: input.async,
    sessionId: input.session_id,
    extraArgs: input.extra_args,
    isolation: input.isolation ?? repoCfg.defaultIsolation ?? "checkpoint",
    timeoutMs: input.timeout_ms,
    maxOutputChars: repoCfg.maxOutputChars ?? ctx.config.runtime.maxOutputChars,
    signal: extra?.signal,
    onEvent: extra?.onEvent,
  });
}

export async function handleAgentStatusTool(
  ctx: AgentToolsContext,
  input: {
    task_id?: string;
    offset_line?: number;
    tail_lines?: number;
    cancel?: boolean;
    wait_ms?: number;
  },
  extra?: {
    signal?: AbortSignal;
    onEvent?: (ev: NormalizedAgentEvent) => void;
  }
): Promise<string> {
  return ctx.taskManager.status({
    taskId: input.task_id,
    offsetLine: input.offset_line,
    tailLines: input.tail_lines,
    cancel: input.cancel,
    waitMs: input.wait_ms,
    signal: extra?.signal,
    onEvent: extra?.onEvent,
  });
}

export async function handleAgentListProvidersTool(
  ctx: AgentToolsContext,
  input: { check_health?: boolean }
): Promise<string> {
  const list = await ctx.registry.list(input.check_health ?? false);
  return JSON.stringify({ providers: list }, null, 2);
}
