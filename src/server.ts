import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadGlobalConfig, resolveGlobalConfigPath } from "./config/loader.js";
import type { GlobalConfig } from "./config/schema.js";
import { AppError, toMcpError, toMcpOk } from "./errors.js";
import { buildProxyCallOptionsFromExtra, McpProxyHub } from "./mcp-proxy/hub.js";
import { ProviderRegistry } from "./providers/registry.js";
import { ProcessRegistry } from "./runtime/process-registry.js";
import { TaskManager } from "./runtime/task-manager.js";
import { PathGuard } from "./security/path-guard.js";
import { PermissionEngine, matchAnyGlob } from "./security/permission-engine.js";
import { SkillRegistry } from "./skills/registry.js";
import {
  buildDescribePayload,
  createToolRegistry,
  formatZodValidationError,
  type AnyToolDefinition,
  type ToolCallExtra,
} from "./tools/registry.js";
import { ShellRunner } from "./tools/shell.js";

export interface RuntimeCore {
  config: GlobalConfig;
  configPath: string;
  pathGuard: PathGuard;
  registry: ProviderRegistry;
  taskManager: TaskManager;
  processRegistry: ProcessRegistry;
  skillRegistry: SkillRegistry;
  shellRunner: ShellRunner;
  mcpProxy: McpProxyHub;
  permissionEngine: PermissionEngine;
}

export interface RuntimeServerBundle extends RuntimeCore {
  server: McpServer;
}

export function createRuntimeCore(
  config = loadGlobalConfig(),
  options: { isDaemonMode?: boolean; configPath?: string } = {}
): RuntimeCore {
  const configPath = options.configPath ?? resolveGlobalConfigPath();
  const managedWorktreesRoot = path.join(config.runtime.stateDir, "worktrees");
  const pathGuard = new PathGuard(
    config.security.allowedRoots,
    config.security.allowAllPaths,
    [managedWorktreesRoot]
  );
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
  const permissionEngine = new PermissionEngine(config.permissions, config.runtime.stateDir);
  return {
    config,
    configPath,
    pathGuard,
    registry,
    taskManager,
    processRegistry,
    skillRegistry,
    shellRunner,
    mcpProxy,
    permissionEngine,
  };
}

const DescribeParamsSchema = z
  .object({
    action: z.string().optional(),
  })
  .strict();

export function createMcpServerForRuntime(core: RuntimeCore): McpServer {
  const { config, mcpProxy, permissionEngine } = core;

  const server = new McpServer({
    name: config.serverName,
    version: config.serverVersion,
  });

  const toolDefs = createToolRegistry(core);
  const toolByName = new Map<string, AnyToolDefinition>(toolDefs.map((d) => [d.name, d]));

  async function executeToolWithAudit(
    entryTool: string,
    def: AnyToolDefinition,
    parsedArgs: Record<string, unknown>,
    extra: ToolCallExtra
  ) {
    const tier = def.effectiveTier ? def.effectiveTier(parsedArgs) : def.tier;
    const secondaryTargets = def.secondaryTargets ? def.secondaryTargets(parsedArgs) : undefined;
    const evalResult = permissionEngine.evaluate({
      entryTool,
      action: def.name,
      tier,
      secondaryTargets,
    });

    if (!evalResult.allowed) {
      permissionEngine.recordAudit({
        entryTool,
        action: def.name,
        tier,
        decision: "deny",
        reasonCode: evalResult.reasonCode,
        durationMs: 0,
        isError: true,
      });
      return toMcpError(
        new AppError(
          "PERMISSION_DENIED",
          evalResult.message ?? `Permission denied for action "${def.name}".`,
          {
            action: def.name,
            entryTool,
            tier,
            reasonCode: evalResult.reasonCode,
          }
        )
      );
    }

    const startedAt = Date.now();
    try {
      const output = await def.handler(parsedArgs, extra, {
        entryTool,
        isReadOnly: permissionEngine.isReadOnlyMode(),
      });
      permissionEngine.recordAudit({
        entryTool,
        action: def.name,
        tier,
        decision: "allow",
        durationMs: Date.now() - startedAt,
        isError: false,
      });
      return toMcpOk(output);
    } catch (err) {
      permissionEngine.recordAudit({
        entryTool,
        action: def.name,
        tier,
        decision: "allow",
        durationMs: Date.now() - startedAt,
        isError: true,
      });
      return toMcpError(err);
    }
  }

  if (permissionEngine.getToolExposure() === "grouped") {
    const readDefs = toolDefs.filter(
      (d) => d.tier === "read" && permissionEngine.isStaticallyAllowed(d.name)
    );
    const writeDefs = toolDefs.filter(
      (d) => d.tier === "write" && permissionEngine.isStaticallyAllowed(d.name)
    );

    if (readDefs.length > 0) {
      const readActions: [string, ...string[]] = ["describe", ...readDefs.map((d) => d.name)];
      const readSignatures = [
        ...readDefs.map((d) => `- ${d.briefSignature}`),
        "- describe({ action? })",
      ].join("\n");

      server.tool(
        "gemini_use_read",
        `Read-only entry tool for gemini-use (files, search, git inspection, process/skill/agent status, schema describe). Pass { action, params }.\nEnabled actions:\n${readSignatures}`,
        {
          action: z.enum(readActions).describe("Read-only action to invoke (or 'describe' for parameter schemas)."),
          params: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("Action-specific parameters object. Call action='describe' if unsure."),
        },
        { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        async (args, extra) => {
          const rawParams = args.params ?? {};
          if (args.action === "describe") {
            const startedAt = Date.now();
            if (matchAnyGlob(config.permissions.denyActions, "describe")) {
              permissionEngine.recordAudit({
                entryTool: "gemini_use_read",
                action: "describe",
                tier: "read",
                decision: "deny",
                reasonCode: "DENY_POLICY",
                durationMs: 0,
                isError: true,
              });
              return toMcpError(
                new AppError("PERMISSION_DENIED", 'Action "describe" is denied by permissions.denyActions policy.')
              );
            }
            const parsedDescribe = DescribeParamsSchema.safeParse(rawParams);
            if (!parsedDescribe.success) {
              return toMcpError(
                new AppError("INVALID_INPUT", `Invalid params for action "describe": ${parsedDescribe.error.message}`)
              );
            }
            try {
              const payload = buildDescribePayload(
                toolDefs,
                permissionEngine,
                parsedDescribe.data.action
              );
              permissionEngine.recordAudit({
                entryTool: "gemini_use_read",
                action: "describe",
                tier: "read",
                decision: "allow",
                durationMs: Date.now() - startedAt,
                isError: false,
              });
              return toMcpOk(payload);
            } catch (err) {
              permissionEngine.recordAudit({
                entryTool: "gemini_use_read",
                action: "describe",
                tier: "read",
                decision: "allow",
                durationMs: Date.now() - startedAt,
                isError: true,
              });
              return toMcpError(err);
            }
          }

          const def = toolByName.get(args.action);
          if (!def) {
            permissionEngine.recordAudit({
              entryTool: "gemini_use_read",
              action: args.action,
              tier: "read",
              decision: "deny",
              reasonCode: "UNKNOWN_ACTION",
              durationMs: 0,
              isError: true,
            });
            return toMcpError(new AppError("INVALID_INPUT", `Unknown read action: "${args.action}".`));
          }

          const parsed = def.strictObjectSchema.safeParse(rawParams);
          if (!parsed.success) {
            return toMcpError(formatZodValidationError(def.name, def, parsed.error));
          }

          return executeToolWithAudit("gemini_use_read", def, parsed.data, extra as ToolCallExtra);
        }
      );
    }

    if (writeDefs.length > 0) {
      const writeActions = writeDefs.map((d) => d.name) as [string, ...string[]];
      const writeSignatures = writeDefs.map((d) => `- ${d.briefSignature}`).join("\n");

      server.tool(
        "gemini_use_write",
        `Mutating & execution entry tool for gemini-use (file edits, shell, git writes, processes, skills, coding agents, MCP proxy calls). Pass { action, params }.\nEnabled actions:\n${writeSignatures}`,
        {
          action: z.enum(writeActions).describe("Mutating or execution action to invoke."),
          params: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("Action-specific parameters object. Call gemini_use_read(action='describe') if unsure."),
        },
        { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        async (args, extra) => {
          const def = toolByName.get(args.action);
          if (!def) {
            permissionEngine.recordAudit({
              entryTool: "gemini_use_write",
              action: args.action,
              tier: "write",
              decision: "deny",
              reasonCode: "UNKNOWN_ACTION",
              durationMs: 0,
              isError: true,
            });
            return toMcpError(new AppError("INVALID_INPUT", `Unknown write action: "${args.action}".`));
          }

          const rawParams = args.params ?? {};
          const parsed = def.strictObjectSchema.safeParse(rawParams);
          if (!parsed.success) {
            return toMcpError(formatZodValidationError(def.name, def, parsed.error));
          }

          return executeToolWithAudit("gemini_use_write", def, parsed.data, extra as ToolCallExtra);
        }
      );
    }

    return server;
  }

  // Default "flat" mode: register built-in tools + dynamic downstream proxy tools
  for (const def of toolDefs) {
    if (!def.exposeInFlat) continue;
    if (!permissionEngine.isStaticallyAllowed(def.name)) continue;

    server.tool(def.name, def.description, def.schema, def.annotations, async (args, extra) => {
      return executeToolWithAudit("flat", def, args as Record<string, unknown>, extra as ToolCallExtra);
    });
  }

  for (const proxied of mcpProxy.listProxiedTools()) {
    if (!permissionEngine.isStaticallyAllowed("mcp_proxy_call", [proxied.namespacedName])) {
      continue;
    }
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
      async (args, extra) => {
        const evalResult = permissionEngine.evaluate({
          entryTool: "flat",
          action: proxied.namespacedName,
          tier: "write",
          secondaryTargets: ["mcp_proxy_call"],
        });
        if (!evalResult.allowed) {
          permissionEngine.recordAudit({
            entryTool: "flat",
            action: proxied.namespacedName,
            tier: "write",
            decision: "deny",
            reasonCode: evalResult.reasonCode,
            durationMs: 0,
            isError: true,
          });
          return toMcpError(
            new AppError(
              "PERMISSION_DENIED",
              evalResult.message ?? `Permission denied for "${proxied.namespacedName}".`,
              {
                action: proxied.namespacedName,
                entryTool: "flat",
                tier: "write",
                reasonCode: evalResult.reasonCode,
              }
            )
          );
        }

        const startedAt = Date.now();
        try {
          const out = await mcpProxy.callTool(
            proxied.namespacedName,
            args.arguments ?? {},
            buildProxyCallOptionsFromExtra(extra as ToolCallExtra)
          );
          permissionEngine.recordAudit({
            entryTool: "flat",
            action: proxied.namespacedName,
            tier: "write",
            decision: "allow",
            durationMs: Date.now() - startedAt,
            isError: false,
          });
          return toMcpOk(out);
        } catch (err) {
          permissionEngine.recordAudit({
            entryTool: "flat",
            action: proxied.namespacedName,
            tier: "write",
            decision: "allow",
            durationMs: Date.now() - startedAt,
            isError: true,
          });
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
