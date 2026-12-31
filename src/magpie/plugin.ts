import { z } from "zod";
import { loadGlobalConfig, resolveGlobalConfigPath } from "../config/loader.js";
import { AppError } from "../errors.js";
import { createRuntimeCore, type RuntimeCore } from "../server.js";
import { matchAnyGlob } from "../security/permission-engine.js";
import {
  buildDescribePayload,
  createToolRegistry,
  formatZodValidationError,
  type AnyToolDefinition,
  type ToolCallExtra,
} from "../tools/registry.js";
import {
  recordLastCleanupResult,
  recordLastMcpAction,
  recordReconcileState,
  refreshLiveStatusSnapshot,
  startLiveStatusSync,
} from "./live-status.js";
import {
  handleManagedCleanupTrigger,
  handleManagedMcpTrigger,
  handleManagedPairTrigger,
  handleManagedRevokeTrigger,
  reconcileManagedTailscaleService,
  resetManagedServiceTestState,
  type ManagedMcpActionKind,
  type ManagedServiceDeps,
} from "./managed-service.js";
import type { CleanupScope } from "./storage-audit.js";
import {
  clearTailscaleGuardCache,
  getTailscaleStatus,
  openTailscalePairing,
  revokeTailscaleOAuth,
  verifyTailscaleRemoteReady,
  type TailscaleGuardDeps,
} from "./tailscale-guard.js";

export type MagpieLaunchMode = "managed" | "manual";

export interface MagpiePluginOptions {
  launchMode?: MagpieLaunchMode;
  autoStart?: boolean;
  pairTriggerAt?: number;
  revokeTriggerAt?: number;
  revokeReopenPair?: boolean;
  cleanupTriggerAt?: number;
  cleanupScope?: CleanupScope;
  mcpActionTriggerAt?: number;
  mcpActionKind?: ManagedMcpActionKind;
  mcpActionServerId?: string;
  mcpActionEnabled?: boolean;
  funnelPort?: number;
  remotePort?: number;
  readOnlyMode?: boolean;
}

interface MagpieToolContext {
  abort?: AbortSignal;
  agent?: string;
}

interface MagpieToolDef {
  description: string;
  args: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx?: MagpieToolContext) => Promise<string>;
}

const DescribeParamsSchema = z
  .object({
    action: z.string().optional(),
  })
  .strict();

function normalizeOptions(raw: unknown): MagpiePluginOptions {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: MagpiePluginOptions = {};
  if (obj.launchMode === "managed" || obj.launchMode === "manual") {
    out.launchMode = obj.launchMode;
  }
  if (typeof obj.autoStart === "boolean") {
    out.autoStart = obj.autoStart;
  }
  if (typeof obj.pairTriggerAt === "number" && Number.isFinite(obj.pairTriggerAt) && obj.pairTriggerAt > 0) {
    out.pairTriggerAt = obj.pairTriggerAt;
  }
  if (typeof obj.revokeTriggerAt === "number" && Number.isFinite(obj.revokeTriggerAt) && obj.revokeTriggerAt > 0) {
    out.revokeTriggerAt = obj.revokeTriggerAt;
  }
  if (typeof obj.revokeReopenPair === "boolean") {
    out.revokeReopenPair = obj.revokeReopenPair;
  }
  if (typeof obj.cleanupTriggerAt === "number" && Number.isFinite(obj.cleanupTriggerAt) && obj.cleanupTriggerAt > 0) {
    out.cleanupTriggerAt = obj.cleanupTriggerAt;
  }
  if (obj.cleanupScope === "all" || obj.cleanupScope === "audit" || obj.cleanupScope === "db") {
    out.cleanupScope = obj.cleanupScope;
  }
  if (obj.funnelPort === 443 || obj.funnelPort === 8443 || obj.funnelPort === 10000) {
    out.funnelPort = obj.funnelPort;
  }
  if (
    typeof obj.remotePort === "number" &&
    Number.isInteger(obj.remotePort) &&
    obj.remotePort >= 1024 &&
    obj.remotePort <= 65535
  ) {
    out.remotePort = obj.remotePort;
  }
  if (typeof obj.readOnlyMode === "boolean") {
    out.readOnlyMode = obj.readOnlyMode;
  }
  if (
    typeof obj.mcpActionTriggerAt === "number" &&
    Number.isFinite(obj.mcpActionTriggerAt) &&
    obj.mcpActionTriggerAt > 0
  ) {
    out.mcpActionTriggerAt = obj.mcpActionTriggerAt;
  }
  if (
    obj.mcpActionKind === "open_editor" ||
    obj.mcpActionKind === "toggle" ||
    obj.mcpActionKind === "reconnect"
  ) {
    out.mcpActionKind = obj.mcpActionKind;
  }
  if (typeof obj.mcpActionServerId === "string" && obj.mcpActionServerId.trim().length > 0) {
    out.mcpActionServerId = obj.mcpActionServerId.trim();
  }
  if (typeof obj.mcpActionEnabled === "boolean") {
    out.mcpActionEnabled = obj.mcpActionEnabled;
  }
  return out;
}

function formatErrorPayload(err: unknown): string {
  if (err instanceof AppError) {
    return JSON.stringify(
      {
        ok: false,
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      null,
      2
    );
  }
  return JSON.stringify(
    {
      ok: false,
      code: "INTERNAL_ERROR",
      message: err instanceof Error ? err.message : String(err),
    },
    null,
    2
  );
}

function createMagpiePlugin(deps?: {
  guardDeps?: TailscaleGuardDeps;
  managedDeps?: ManagedServiceDeps;
  stateDirOverride?: string;
  disableBackgroundReconcile?: boolean;
}) {
  return async (
    _input?: Record<string, unknown>,
    rawOptions?: unknown
  ): Promise<{ tool: Record<string, MagpieToolDef> }> => {
    const resolvedRawOptions =
      rawOptions && typeof rawOptions === "object" && Object.keys(rawOptions as Record<string, unknown>).length > 0
        ? rawOptions
        : _input && typeof _input === "object" && "options" in _input
          ? (_input as Record<string, unknown>).options
          : rawOptions;
    const pluginOpts = normalizeOptions(resolvedRawOptions);
    const configPath = resolveGlobalConfigPath();
    const config = loadGlobalConfig({ configPath });
    const stateDir = deps?.stateDirOverride ?? config.runtime.stateDir;
    const effectiveReadOnly = config.permissions.readOnlyMode || pluginOpts.readOnlyMode === true;
    const defaultRemotePort = pluginOpts.remotePort ?? config.transport.remotePort;
    const defaultFunnelPort = pluginOpts.funnelPort ?? 443;
    const launchMode: MagpieLaunchMode = pluginOpts.launchMode ?? "managed";
    // Default to auto-starting in managed sandbox mode on install/upgrade/reload
    // unless the user explicitly disables autoStart (`false`) or switches to manual mode.
    const autoStart = launchMode === "managed" && pluginOpts.autoStart !== false;

    recordReconcileState({
      autoStart,
      action: autoStart ? "starting" : "disabled",
      reason: null,
    });

    // Background non-blocking status snapshot sync for the CSP-sandboxed Magpie plugin page.
    // Writes non-secret status into magpie/page/live-status.js so the page can load it via script-src
    // even under Magpie's strict `connect-src 'none'` CSP.
    if (!deps?.disableBackgroundReconcile) {
      startLiveStatusSync({ remotePort: defaultRemotePort, stateDir, configPath });
    }

    // Background non-blocking reconciliation on install, upgrade, reload, or option change.
    // Always runs reconcileManagedTailscaleService so enabling autoStart boots/reuses the daemon
    // and disabling autoStart (or switching to manual) cleanly stops an owned sandbox daemon.
    if (!deps?.disableBackgroundReconcile) {
      const managedDeps = deps?.managedDeps ?? (deps?.guardDeps ? { guardDeps: deps.guardDeps } : undefined);
      void reconcileManagedTailscaleService({
        config,
        stateDir,
        launchMode,
        autoStart,
        remotePort: defaultRemotePort,
        funnelPort: defaultFunnelPort,
        readOnlyMode: pluginOpts.readOnlyMode === true,
        deps: managedDeps,
      })
        .then((res) => {
          recordReconcileState({
            autoStart,
            action: res.action,
            reason: res.reason ? res.reason.slice(0, 140) : null,
          });
          return handleManagedRevokeTrigger({
            stateDir,
            revokeTriggerAt: pluginOpts.revokeTriggerAt,
            revokeReopenPair: pluginOpts.revokeReopenPair,
            deps: managedDeps,
          });
        })
        .then(() =>
          handleManagedPairTrigger({
            stateDir,
            pairTriggerAt: pluginOpts.pairTriggerAt,
            deps: managedDeps,
          })
        )
        .then(() => {
          const cleanupRes = handleManagedCleanupTrigger({
            stateDir,
            cleanupTriggerAt: pluginOpts.cleanupTriggerAt,
            cleanupScope: pluginOpts.cleanupScope,
            deps: managedDeps,
          });
          if (cleanupRes.triggered && cleanupRes.result) {
            recordLastCleanupResult(cleanupRes.result);
          }
          return handleManagedMcpTrigger({
            stateDir,
            configPath,
            remotePort: defaultRemotePort,
            readOnlyMode: effectiveReadOnly,
            mcpActionTriggerAt: pluginOpts.mcpActionTriggerAt,
            mcpActionKind: pluginOpts.mcpActionKind,
            mcpActionServerId: pluginOpts.mcpActionServerId,
            mcpActionEnabled: pluginOpts.mcpActionEnabled,
            syncLocalCore: async (serverId) => {
              if (!corePromise) return;
              const { core } = await corePromise;
              const fresh = loadGlobalConfig({ configPath });
              core.config.mcpServers = fresh.mcpServers;
              await core.mcpProxy.reloadConfigs(fresh.mcpServers, { forceServerId: serverId });
            },
            onFeedback: (fb) => recordLastMcpAction(fb),
            onRefreshLiveStatus: async () => {
              await refreshLiveStatusSnapshot({ remotePort: defaultRemotePort, stateDir, configPath });
            },
            deps: managedDeps,
          });
        })
        .catch((err) => {
          recordReconcileState({
            autoStart,
            action: "error",
            reason: err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140),
          });
        })
        .finally(() => {
          void refreshLiveStatusSnapshot({ remotePort: defaultRemotePort, stateDir, configPath });
        });
    }

    // Lazy RuntimeCore so `magpie plugin add` / `magpie plugin --json` stay fast and never open SQLite
    let corePromise: Promise<{
      core: RuntimeCore;
      toolDefs: AnyToolDefinition[];
      toolByName: Map<string, AnyToolDefinition>;
    }> | null = null;

    async function getLazyRuntime() {
      if (!corePromise) {
        corePromise = (async () => {
          const runtimeConfig = {
            ...config,
            permissions: {
              ...config.permissions,
              // Plugin options can monotonically tighten to read-only, never weaken config.yaml
              readOnlyMode: config.permissions.readOnlyMode || pluginOpts.readOnlyMode === true,
            },
          };
          const core = createRuntimeCore(runtimeConfig, { isDaemonMode: false });
          await core.taskManager.init();
          await core.processRegistry.init();
          await core.mcpProxy.connectAll();
          const toolDefs = createToolRegistry(core);
          const toolByName = new Map<string, AnyToolDefinition>(toolDefs.map((d) => [d.name, d]));
          return { core, toolDefs, toolByName };
        })();
      }
      return corePromise;
    }

    async function executeGuardedAction(
      entryTool: "gemini_use_read" | "gemini_use_write",
      action: string,
      rawParams: Record<string, unknown>,
      ctx?: MagpieToolContext
    ): Promise<string> {
      const guard = await verifyTailscaleRemoteReady(stateDir, { deps: deps?.guardDeps });
      if (!guard.ready) {
        return JSON.stringify(
          {
            ok: false,
            code: guard.code,
            message: guard.message,
            nextSteps: guard.nextSteps,
            ...(guard.details ? { details: guard.details } : {}),
          },
          null,
          2
        );
      }

      const { core, toolDefs, toolByName } = await getLazyRuntime();
      const { permissionEngine } = core;

      if (entryTool === "gemini_use_read" && action === "describe") {
        const startedAt = Date.now();
        if (matchAnyGlob(core.config.permissions.denyActions, "describe")) {
          permissionEngine.recordAudit({
            entryTool,
            action: "describe",
            tier: "read",
            decision: "deny",
            reasonCode: "DENY_POLICY",
            durationMs: 0,
            isError: true,
          });
          return formatErrorPayload(
            new AppError(
              "PERMISSION_DENIED",
              'Action "describe" is denied by permissions.denyActions policy.'
            )
          );
        }
        const parsedDescribe = DescribeParamsSchema.safeParse(rawParams);
        if (!parsedDescribe.success) {
          return formatErrorPayload(
            new AppError(
              "INVALID_INPUT",
              `Invalid params for action "describe": ${parsedDescribe.error.message}`
            )
          );
        }
        try {
          const payload = buildDescribePayload(
            toolDefs,
            permissionEngine,
            parsedDescribe.data.action
          );
          permissionEngine.recordAudit({
            entryTool,
            action: "describe",
            tier: "read",
            decision: "allow",
            durationMs: Date.now() - startedAt,
            isError: false,
          });
          return payload;
        } catch (err) {
          permissionEngine.recordAudit({
            entryTool,
            action: "describe",
            tier: "read",
            decision: "allow",
            durationMs: Date.now() - startedAt,
            isError: true,
          });
          return formatErrorPayload(err);
        }
      }

      const def = toolByName.get(action);
      if (!def) {
        permissionEngine.recordAudit({
          entryTool,
          action,
          tier: entryTool === "gemini_use_read" ? "read" : "write",
          decision: "deny",
          reasonCode: "UNKNOWN_ACTION",
          durationMs: 0,
          isError: true,
        });
        return formatErrorPayload(new AppError("INVALID_INPUT", `Unknown action "${action}".`));
      }

      const parsed = def.strictObjectSchema.safeParse(rawParams);
      if (!parsed.success) {
        return formatErrorPayload(formatZodValidationError(def.name, def, parsed.error));
      }

      const tier = def.effectiveTier ? def.effectiveTier(parsed.data) : def.tier;
      const secondaryTargets = def.secondaryTargets ? def.secondaryTargets(parsed.data) : undefined;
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
        return formatErrorPayload(
          new AppError(
            "PERMISSION_DENIED",
            evalResult.message ?? `Permission denied for action "${def.name}".`,
            { action: def.name, entryTool, tier, reasonCode: evalResult.reasonCode }
          )
        );
      }

      const startedAt = Date.now();
      try {
        const extra: ToolCallExtra = { signal: ctx?.abort };
        const output = await def.handler(parsed.data, extra, {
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
        return output;
      } catch (err) {
        permissionEngine.recordAudit({
          entryTool,
          action: def.name,
          tier,
          decision: "allow",
          durationMs: Date.now() - startedAt,
          isError: true,
        });
        return formatErrorPayload(err);
      }
    }

    return {
      tool: {
        remote_status: {
          description:
            "Inspect Gemini Use Tailscale Funnel + OAuth 2.0 remote status, MCP URL, OS service state, launchMode, and pairing readiness (Tailscale-only mode).",
          args: {
            type: "object",
            properties: {
              force_refresh: {
                type: "boolean",
                description: "Bypass the 15s Tailscale Funnel cache and probe live status (default: true).",
              },
            },
            additionalProperties: false,
          },
          async execute(args) {
            const forceRefresh = args?.force_refresh !== false;
            const status = await getTailscaleStatus(stateDir, defaultRemotePort, {
              forceRefresh,
              deps: deps?.guardDeps,
            });
            return JSON.stringify(
              {
                ...status,
                pluginOptions: {
                  launchMode,
                  autoStart,
                  funnelPort: defaultFunnelPort,
                  remotePort: defaultRemotePort,
                  readOnlyMode: pluginOpts.readOnlyMode === true,
                },
              },
              null,
              2
            );
          },
        },

        oauth_pair: {
          description:
            "Open a temporary one-time OAuth 2.0 pairing window (30-900s) for Gemini App / remote MCP clients over Tailscale Funnel. Fails closed if Tailscale Funnel + OAuth daemon is not active.",
          args: {
            type: "object",
            properties: {
              ttl_sec: {
                type: "integer",
                minimum: 30,
                maximum: 900,
                description: "Pairing window duration in seconds (default: 300).",
              },
            },
            additionalProperties: false,
          },
          async execute(args) {
            const ttlSec = typeof args?.ttl_sec === "number" ? args.ttl_sec : 300;
            try {
              const res = await openTailscalePairing(stateDir, ttlSec, { deps: deps?.guardDeps });
              return JSON.stringify(res, null, 2);
            } catch (err) {
              return formatErrorPayload(err);
            }
          },
        },

        oauth_revoke: {
          description:
            "Revoke all active OAuth 2.0 tokens and registered clients (disconnecting remote MCP sessions) and optionally open a fresh one-time pairing window to re-authenticate. Fails closed if Tailscale Funnel + OAuth daemon is not active.",
          args: {
            type: "object",
            properties: {
              reopen_pairing: {
                type: "boolean",
                description: "Immediately open a new one-time pairing window after revoking (default: true).",
              },
              ttl_sec: {
                type: "integer",
                minimum: 30,
                maximum: 900,
                description: "New pairing window duration in seconds when reopen_pairing is true (default: 300).",
              },
            },
            additionalProperties: false,
          },
          async execute(args) {
            const reopenPairing = args?.reopen_pairing !== false;
            const ttlSec = typeof args?.ttl_sec === "number" ? args.ttl_sec : 300;
            try {
              const res = await revokeTailscaleOAuth(stateDir, {
                reopenPairing,
                ttlSec,
                deps: deps?.guardDeps,
              });
              return JSON.stringify(res, null, 2);
            } catch (err) {
              return formatErrorPayload(err);
            }
          },
        },

        read: {
          description:
            "Tailscale-guarded read-only entry for gemini-use (fs_read, fs_read_many, repo_gather, fs_search, git_diff, git_inspect, git_worktree_list, agent_status, agent_list_providers, mcp_proxy_status, process_inspect, skill_inspect, describe). Requires active Tailscale Funnel + OAuth 2.0 mode.",
          args: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: [
                  "describe",
                  "fs_read",
                  "fs_read_many",
                  "repo_gather",
                  "fs_search",
                  "git_diff",
                  "git_inspect",
                  "git_worktree_list",
                  "agent_status",
                  "agent_list_providers",
                  "mcp_proxy_status",
                  "process_inspect",
                  "skill_inspect",
                ],
                description: "Read-only action to invoke (use 'describe' to inspect schemas).",
              },
              params: {
                type: "object",
                description: "Action-specific parameters object.",
              },
            },
            required: ["action"],
            additionalProperties: false,
          },
          async execute(args, ctx) {
            const action = typeof args?.action === "string" ? args.action : "";
            const params =
              args?.params && typeof args.params === "object"
                ? (args.params as Record<string, unknown>)
                : {};
            return executeGuardedAction("gemini_use_read", action, params, ctx);
          },
        },

        write: {
          description:
            "Tailscale-guarded mutating/execution entry for gemini-use (fs_edit, fs_batch_edit, shell_exec, shell_batch, git_stage_and_commit, git_checkpoint, git_rollback, git_worktree_apply, git_worktree_cleanup, agent_run, agent_cancel, mcp_proxy_call, process_control, skill_run). Requires active Tailscale Funnel + OAuth 2.0 mode.",
          args: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: [
                  "fs_edit",
                  "fs_batch_edit",
                  "shell_exec",
                  "shell_batch",
                  "git_stage_and_commit",
                  "git_checkpoint",
                  "git_rollback",
                  "git_worktree_apply",
                  "git_worktree_cleanup",
                  "agent_run",
                  "agent_cancel",
                  "mcp_proxy_call",
                  "process_control",
                  "skill_run",
                ],
                description: "Mutating or execution action to invoke.",
              },
              params: {
                type: "object",
                description: "Action-specific parameters object.",
              },
            },
            required: ["action"],
            additionalProperties: false,
          },
          async execute(args, ctx) {
            const action = typeof args?.action === "string" ? args.action : "";
            const params =
              args?.params && typeof args.params === "object"
                ? (args.params as Record<string, unknown>)
                : {};
            return executeGuardedAction("gemini_use_write", action, params, ctx);
          },
        },
      },
    };
  };
}

// Magpie invokes every exported function as a plugin.
// Export ONLY default { id, server } and keep test utilities on non-function `_internal`.
export const _internal = {
  createMagpiePlugin,
  normalizeOptions,
  clearTailscaleGuardCache,
  reconcileManagedTailscaleService,
  handleManagedPairTrigger,
  handleManagedRevokeTrigger,
  handleManagedCleanupTrigger,
  resetManagedServiceTestState,
};

export default {
  id: "gemini-use",
  server: createMagpiePlugin(),
};
