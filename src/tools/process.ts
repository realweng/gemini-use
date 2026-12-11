import { AppError } from "../errors.js";
import type { ProcessRegistry } from "../runtime/process-registry.js";

export interface ProcessToolsContext {
  processRegistry: ProcessRegistry;
}

export interface ProcessInspectInput {
  action: "list" | "status" | "logs";
  id?: string;
  health_check?: string;
  cursor?: string;
  tail_lines?: number;
  max_chars?: number;
  raw?: boolean;
}

export interface ProcessControlInput {
  action: "start" | "stop" | "restart";
  id: string;
  command?: string;
  args?: string[];
  cwd?: string;
  health_check?: string;
  ready_timeout_ms?: number;
}

export interface ProcessInspectOptions {
  refreshIdleTtl?: boolean;
  allowHealthOverride?: boolean;
}

export async function handleProcessInspect(
  ctx: ProcessToolsContext,
  input: ProcessInspectInput,
  options: ProcessInspectOptions = {}
): Promise<string> {
  if (input.action === "list") {
    return JSON.stringify(ctx.processRegistry.list(), null, 2);
  }

  if (!input.id || !input.id.trim()) {
    throw new AppError("INVALID_INPUT", `process_inspect(action="${input.action}") requires "id".`);
  }

  if (input.action === "status") {
    if (options.allowHealthOverride === false && input.health_check !== undefined) {
      throw new AppError(
        "PERMISSION_DENIED",
        "health_check override is not permitted under read-only inspection."
      );
    }
    const res = await ctx.processRegistry.status(input.id, input.health_check);
    return JSON.stringify(res, null, 2);
  }

  const res = await ctx.processRegistry.readLogs(
    {
      id: input.id,
      cursor: input.cursor,
      tail_lines: input.tail_lines,
      max_chars: input.max_chars,
      raw: input.raw,
    },
    options.refreshIdleTtl ?? true
  );
  return JSON.stringify(res, null, 2);
}

export async function handleProcessControl(
  ctx: ProcessToolsContext,
  input: ProcessControlInput
): Promise<string> {
  if (input.action === "start") {
    if (!input.command || !input.command.trim()) {
      throw new AppError("INVALID_INPUT", `process_control(action="start") requires "command".`);
    }
    const res = await ctx.processRegistry.start({
      id: input.id,
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      health_check: input.health_check,
      ready_timeout_ms: input.ready_timeout_ms,
    });
    return JSON.stringify(res, null, 2);
  }

  if (input.action === "stop") {
    const res = await ctx.processRegistry.stop(input.id);
    return JSON.stringify({ stopped: true, record: res }, null, 2);
  }

  const res = await ctx.processRegistry.restart({
    id: input.id,
    command: input.command,
    args: input.args,
    cwd: input.cwd,
    health_check: input.health_check,
    ready_timeout_ms: input.ready_timeout_ms,
  });
  return JSON.stringify(res, null, 2);
}
