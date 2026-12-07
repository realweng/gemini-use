import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DownstreamMcpServerConfig } from "../config/schema.js";
import { AppError } from "../errors.js";
import { buildSafeEnv } from "../security/command-guard.js";
import { isToolAllowed, toNamespacedToolName } from "./namespace.js";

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

interface ConnectedDownstream {
  config: DownstreamMcpServerConfig;
  client: Client;
  tools: ProxiedToolDescriptor[];
}

function expandEnvPlaceholders(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, key: string) => env[key] ?? "");
}

export class McpProxyHub {
  private readonly configs: DownstreamMcpServerConfig[];
  private readonly connections = new Map<string, ConnectedDownstream>();
  private readonly errors = new Map<string, string>();
  private readonly toolIndex = new Map<string, ProxiedToolDescriptor>();

  constructor(servers: Record<string, DownstreamMcpServerConfig> = {}) {
    this.configs = Object.entries(servers).map(([id, cfg]) => ({ ...cfg, id }));
  }

  async connectAll(): Promise<DownstreamServerStatus[]> {
    await this.closeAll();
    this.errors.clear();
    this.toolIndex.clear();

    await Promise.all(
      this.configs
        .filter((cfg) => cfg.enabled)
        .map((cfg) => this.connectOne(cfg))
    );

    return this.getStatus();
  }

  private async connectOne(cfg: DownstreamMcpServerConfig): Promise<void> {
    const client = new Client(
      { name: "gemini-use-proxy", version: "0.4.0" },
      { capabilities: {} }
    );

    try {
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
        await client.connect(transport);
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
        await client.connect(transport);
      }

      const listed = await client.listTools();
      const filtered: ProxiedToolDescriptor[] = [];

      for (const tool of listed.tools ?? []) {
        if (!isToolAllowed(tool.name, cfg.allowTools, cfg.denyTools)) {
          continue;
        }
        const namespacedName = toNamespacedToolName(cfg.id, tool.name);
        const desc: ProxiedToolDescriptor = {
          serverId: cfg.id,
          originalName: tool.name,
          namespacedName,
          description: `[${cfg.id}] ${tool.description ?? tool.name}`,
          inputSchema: (tool.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
        };
        filtered.push(desc);
        this.toolIndex.set(namespacedName, desc);
      }

      this.connections.set(cfg.id, { config: cfg, client, tools: filtered });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(cfg.id, msg);
      console.error(`[gemini-use-proxy] failed to connect "${cfg.id}": ${msg}`);
      await client.close().catch(() => {});
    }
  }

  listProxiedTools(): ProxiedToolDescriptor[] {
    return Array.from(this.toolIndex.values());
  }

  async callTool(namespacedName: string, args: Record<string, unknown> = {}): Promise<string> {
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

    const startedAt = Date.now();
    const res = await conn.client.callTool({
      name: desc.originalName,
      arguments: args,
    });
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

  async closeAll(): Promise<void> {
    for (const conn of this.connections.values()) {
      await conn.client.close().catch(() => {});
    }
    this.connections.clear();
  }
}
