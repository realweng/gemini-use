import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DownstreamMcpServerConfig } from "../config/schema.js";
import { AppError } from "../errors.js";
import { buildSafeEnv } from "../security/command-guard.js";
import { isToolAllowed, toNamespacedToolName } from "./namespace.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export interface ProxiedToolDescriptor {
  serverId: string;
  originalName: string;
  namespacedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface DownstreamServerStatus {
  id: string;
  transport: "stdio" | "http";
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  tools: string[];
  error?: string;
}

export interface RedactedDownstreamServerSummary {
  id: string;
  transport: "stdio" | "http";
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  error?: string;
}

export interface RedactedMcpProxySummary {
  servers: RedactedDownstreamServerSummary[];
  totalTools: number;
}

export interface CallProxiedToolOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onprogress?: (progress: { progress: number; total?: number; message?: string }) => void;
}

export interface ProxyToolCallExtra {
  _meta?: { progressToken?: string | number };
  signal?: AbortSignal;
  sendNotification?: unknown;
}

export function buildProxyCallOptionsFromExtra(
  extra?: ProxyToolCallExtra
): CallProxiedToolOptions {
  const progressToken = extra?._meta?.progressToken;
  const sendNotification =
    typeof extra?.sendNotification === "function"
      ? (extra.sendNotification as (notification: {
          method: "notifications/progress";
          params: {
            progressToken: string | number;
            progress: number;
            total?: number;
            message?: string;
          };
        }) => Promise<void>)
      : undefined;

  return {
    ...(extra?.signal ? { signal: extra.signal } : {}),
    ...(progressToken !== undefined && sendNotification
      ? {
          onprogress: (progress: { progress: number; total?: number; message?: string }) => {
            void sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: progress.progress,
                ...(progress.total !== undefined ? { total: progress.total } : {}),
                ...(progress.message !== undefined ? { message: progress.message } : {}),
              },
            }).catch(() => {});
          },
        }
      : {}),
  };
}

export function sanitizeProxyError(raw?: string): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(api[_-]?key|token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

interface ConnectedDownstream {
  config: DownstreamMcpServerConfig;
  configHash: string;
  client: Client;
  tools: ProxiedToolDescriptor[];
}

function expandEnvPlaceholders(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, key: string) => env[key] ?? "");
}

function computeConfigHash(cfg: DownstreamMcpServerConfig): string {
  const canonical = {
    id: cfg.id,
    transport: cfg.transport,
    enabled: cfg.enabled,
    command: cfg.command ?? "",
    args: cfg.args ?? [],
    env: Object.entries(cfg.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    url: cfg.url ?? "",
    headers: Object.entries(cfg.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    allowTools: cfg.allowTools ?? [],
    denyTools: cfg.denyTools ?? [],
    timeoutMs: cfg.timeoutMs,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function withConnectTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Connection timed out after ${timeoutMs}ms (${label})`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export class McpProxyHub {
  private configs: DownstreamMcpServerConfig[];
  private readonly connections = new Map<string, ConnectedDownstream>();
  private readonly errors = new Map<string, string>();
  private readonly toolIndex = new Map<string, ProxiedToolDescriptor>();
  private readonly connectTimeoutMs: number;
  private opQueue: Promise<unknown> = Promise.resolve();

  constructor(
    servers: Record<string, DownstreamMcpServerConfig> = {},
    options?: { connectTimeoutMs?: number }
  ) {
    this.configs = Object.entries(servers).map(([id, cfg]) => ({ ...cfg, id }));
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private removeToolsForServer(serverId: string): void {
    for (const [name, desc] of this.toolIndex.entries()) {
      if (desc.serverId === serverId) {
        this.toolIndex.delete(name);
      }
    }
  }

  private setToolsForServer(serverId: string, tools: ProxiedToolDescriptor[]): void {
    this.removeToolsForServer(serverId);
    for (const desc of tools) {
      this.toolIndex.set(desc.namespacedName, desc);
    }
  }

  private async disconnectOne(serverId: string): Promise<void> {
    const existing = this.connections.get(serverId);
    this.connections.delete(serverId);
    this.removeToolsForServer(serverId);
    if (existing) {
      await existing.client.close().catch(() => {});
    }
  }

  private async buildStagedConnection(cfg: DownstreamMcpServerConfig): Promise<ConnectedDownstream> {
    const client = new Client(
      { name: "gemini-use-proxy", version: "0.13.0" },
      { capabilities: {} }
    );

    try {
      const handshakeTimeout = Math.min(this.connectTimeoutMs, Math.max(cfg.timeoutMs, 1_000));
      if (cfg.transport === "stdio") {
        if (!cfg.command) {
          throw new Error(`stdio downstream MCP "${cfg.id}" requires command.`);
        }
        const safeEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(buildSafeEnv(cfg.env))) {
          if (typeof v === "string") safeEnv[k] = v;
        }
        const transport = new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env: safeEnv,
        });
        await withConnectTimeout(client.connect(transport), handshakeTimeout, cfg.id);
      } else {
        const rawUrl = expandEnvPlaceholders(cfg.url ?? "").trim();
        if (!rawUrl) {
          throw new Error(`http downstream MCP "${cfg.id}" requires url.`);
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(cfg.headers ?? {})) {
          headers[k] = expandEnvPlaceholders(v);
        }
        const transport = new StreamableHTTPClientTransport(new URL(rawUrl), {
          requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
        });
        await withConnectTimeout(client.connect(transport), handshakeTimeout, cfg.id);
      }

      const listed = await client.listTools(undefined, { timeout: handshakeTimeout });
      const filtered: ProxiedToolDescriptor[] = [];

      for (const tool of listed.tools ?? []) {
        if (!isToolAllowed(tool.name, cfg.allowTools, cfg.denyTools)) {
          continue;
        }
        const namespacedName = toNamespacedToolName(cfg.id, tool.name);
        filtered.push({
          serverId: cfg.id,
          originalName: tool.name,
          namespacedName,
          description: `[${cfg.id}] ${tool.description ?? tool.name}`,
          inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {
            type: "object",
            properties: {},
          },
        });
      }

      return {
        config: cfg,
        configHash: computeConfigHash(cfg),
        client,
        tools: filtered,
      };
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
  }

  private async connectAndSwapOne(cfg: DownstreamMcpServerConfig): Promise<void> {
    const previous = this.connections.get(cfg.id);
    try {
      const staged = await this.buildStagedConnection(cfg);
      this.connections.set(cfg.id, staged);
      this.setToolsForServer(cfg.id, staged.tools);
      this.errors.delete(cfg.id);
      if (previous && previous.client !== staged.client) {
        await previous.client.close().catch(() => {});
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(cfg.id, msg);
      console.error(`[gemini-use-proxy] failed to connect "${cfg.id}": ${msg}`);
      // If a previous connection existed for this changed/reconnected server, tear it down cleanly
      if (previous) {
        await this.disconnectOne(cfg.id);
      }
    }
  }

  async connectAll(): Promise<DownstreamServerStatus[]> {
    return this.enqueue(async () => {
      await this.closeAllInternal();
      this.errors.clear();
      this.toolIndex.clear();

      await Promise.all(
        this.configs
          .filter((cfg) => cfg.enabled)
          .map((cfg) => this.connectAndSwapOne(cfg))
      );

      return this.getStatus();
    });
  }

  /**
   * Incremental, serialized hot-reload:
   * - Unchanged & connected servers are left untouched (zero interruption to in-flight callTool).
   * - Removed or disabled servers are disconnected cleanly.
   * - Added, modified, or forceServerId servers are staged first, then atomically swapped in.
   */
  async reloadConfigs(
    servers: Record<string, DownstreamMcpServerConfig>,
    options?: { forceServerId?: string }
  ): Promise<DownstreamServerStatus[]> {
    return this.enqueue(async () => {
      const nextList = Object.entries(servers).map(([id, cfg]) => ({ ...cfg, id }));
      const nextById = new Map<string, DownstreamMcpServerConfig>(
        nextList.map((cfg) => [cfg.id, cfg])
      );
      this.configs = nextList;

      // 1. Disconnect removed or newly disabled servers
      const toDisconnect: string[] = [];
      for (const existingId of this.connections.keys()) {
        const nextCfg = nextById.get(existingId);
        if (!nextCfg || !nextCfg.enabled) {
          toDisconnect.push(existingId);
        }
      }
      for (const errId of Array.from(this.errors.keys())) {
        const nextCfg = nextById.get(errId);
        if (!nextCfg || !nextCfg.enabled) {
          this.errors.delete(errId);
        }
      }
      await Promise.all(toDisconnect.map((id) => this.disconnectOne(id)));

      // 2. Connect added, changed, offline, or explicitly forced servers
      const toConnect: DownstreamMcpServerConfig[] = [];
      for (const cfg of nextList) {
        if (!cfg.enabled) continue;
        const current = this.connections.get(cfg.id);
        const nextHash = computeConfigHash(cfg);
        const forced = options?.forceServerId === cfg.id;
        if (!forced && current && current.configHash === nextHash) {
          continue;
        }
        toConnect.push(cfg);
      }

      await Promise.all(toConnect.map((cfg) => this.connectAndSwapOne(cfg)));
      return this.getStatus();
    });
  }

  listProxiedTools(): ProxiedToolDescriptor[] {
    return Array.from(this.toolIndex.values());
  }

  async callTool(
    namespacedName: string,
    args: Record<string, unknown> = {},
    options?: CallProxiedToolOptions
  ): Promise<string> {
    const desc = this.toolIndex.get(namespacedName);
    if (!desc) {
      throw new AppError(
        "NOT_FOUND",
        `Unknown proxied MCP tool "${namespacedName}". Run mcp_proxy_status to see available downstream tools.`,
        { available: Array.from(this.toolIndex.keys()) }
      );
    }

    const conn = this.connections.get(desc.serverId);
    if (!conn) {
      throw new AppError("INTERNAL_ERROR", `Downstream MCP server "${desc.serverId}" is not connected.`);
    }

    const timeout = options?.timeoutMs ?? conn.config.timeoutMs;
    const requestOptions = {
      ...(typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? { timeout, resetTimeoutOnProgress: true }
        : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onprogress ? { onprogress: options.onprogress } : {}),
    };

    const startedAt = Date.now();
    const res = await conn.client.callTool(
      {
        name: desc.originalName,
        arguments: args,
      },
      undefined,
      Object.keys(requestOptions).length > 0 ? requestOptions : undefined
    );
    const elapsedMs = Date.now() - startedAt;
    console.error(
      `[gemini-use-proxy] audit call ${namespacedName} (${elapsedMs}ms, isError=${Boolean(res.isError)})`
    );

    const content = Array.isArray(res.content) ? res.content : [];
    const textParts = content
      .map((item) => {
        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
          return item.text;
        }
        return JSON.stringify(item);
      })
      .join("\n");

    if (res.isError) {
      throw new AppError(
        "INTERNAL_ERROR",
        `Downstream tool "${namespacedName}" returned error: ${textParts || "unknown error"}`
      );
    }
    return textParts || "(empty response)";
  }

  getStatus(): DownstreamServerStatus[] {
    return this.configs.map((cfg) => {
      const conn = this.connections.get(cfg.id);
      return {
        id: cfg.id,
        transport: cfg.transport,
        enabled: cfg.enabled,
        connected: Boolean(conn),
        toolCount: conn?.tools.length ?? 0,
        tools: conn?.tools.map((t) => t.namespacedName) ?? [],
        ...(this.errors.has(cfg.id) ? { error: this.errors.get(cfg.id) } : {}),
      };
    });
  }

  getRedactedSummary(): RedactedMcpProxySummary {
    const servers: RedactedDownstreamServerSummary[] = this.configs.map((cfg) => {
      const conn = this.connections.get(cfg.id);
      const err = sanitizeProxyError(this.errors.get(cfg.id));
      return {
        id: cfg.id,
        transport: cfg.transport,
        enabled: cfg.enabled,
        connected: Boolean(conn),
        toolCount: conn?.tools.length ?? 0,
        ...(err ? { error: err } : {}),
      };
    });
    const totalTools = servers.reduce((sum, s) => sum + s.toolCount, 0);
    return { servers, totalTools };
  }

  private async closeAllInternal(): Promise<void> {
    for (const conn of this.connections.values()) {
      await conn.client.close().catch(() => {});
    }
    this.connections.clear();
  }

  async closeAll(): Promise<void> {
    return this.enqueue(async () => {
      await this.closeAllInternal();
      this.toolIndex.clear();
    });
  }
}
