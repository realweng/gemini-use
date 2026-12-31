import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { AppError } from "../errors.js";
import { hardenPermissions } from "../transport/oauth-crypto.js";
import {
  DownstreamMcpServerSchema,
  type DownstreamMcpServerConfig,
} from "./schema.js";

export const MCP_SERVER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface SecretMapPatch {
  set?: Record<string, string>;
  remove?: string[];
}

export interface UpsertMcpServerInput {
  id: string;
  transport: "http" | "stdio";
  enabled?: boolean;
  // http
  url?: string;
  headersPatch?: SecretMapPatch;
  // stdio
  command?: string;
  args?: string[];
  envPatch?: SecretMapPatch;
  // shared
  allowTools?: string[];
  denyTools?: string[];
  timeoutMs?: number;
}

export interface RedactedMcpServerEditorItem {
  id: string;
  transport: "http" | "stdio";
  enabled: boolean;
  url?: string;
  command?: string;
  args: string[];
  headerKeys: string[];
  envKeys: string[];
  allowTools: string[];
  denyTools: string[];
  timeoutMs: number;
}

export function validateMcpServerId(rawId: string): string {
  const id = rawId.trim();
  if (!MCP_SERVER_ID_REGEX.test(id)) {
    throw new AppError(
      "INVALID_INPUT",
      `Invalid MCP server id "${rawId}". Use 1-64 characters matching [a-zA-Z0-9._-], starting with a letter or digit.`
    );
  }
  return id;
}

function validateHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AppError("INVALID_INPUT", "HTTP MCP server requires a non-empty url.");
  }
  // Allow ${ENV_VAR} placeholders inside URL while validating scheme when literal
  if (!trimmed.includes("${")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new AppError("INVALID_INPUT", `Invalid HTTP MCP url: "${trimmed}".`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError(
        "INVALID_INPUT",
        `HTTP MCP url must use http:// or https:// protocol, got "${parsed.protocol}".`
      );
    }
  }
  return trimmed;
}

function cleanStringArray(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

function applySecretPatch(
  existing: Record<string, string> | undefined,
  patch: SecretMapPatch | undefined
): Record<string, string> | undefined {
  const next: Record<string, string> = { ...(existing ?? {}) };
  if (patch?.remove) {
    for (const key of patch.remove) {
      const k = key.trim();
      if (k) delete next[k];
    }
  }
  if (patch?.set) {
    for (const [rawKey, rawVal] of Object.entries(patch.set)) {
      const key = rawKey.trim();
      if (!key) continue;
      // Preserve existing value when editor submits empty string for an already-configured key
      if (rawVal === "" && key in next) {
        continue;
      }
      next[key] = rawVal;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function parseConfigDocument(configPath: string): {
  doc: YAML.Document.Parsed;
  rawObj: Record<string, unknown>;
} {
  if (!fs.existsSync(configPath)) {
    const doc = YAML.parseDocument("{}\n");
    return { doc, rawObj: {} };
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const doc = YAML.parseDocument(raw);
  if (doc.errors.length > 0) {
    throw new AppError(
      "INVALID_INPUT",
      `Failed to parse YAML config at ${configPath}: ${doc.errors[0].message}`
    );
  }
  const js = doc.toJS();
  if (js !== null && js !== undefined && (typeof js !== "object" || Array.isArray(js))) {
    throw new AppError("INVALID_INPUT", `Config file must contain a YAML mapping: ${configPath}`);
  }
  if (!doc.contents || !YAML.isMap(doc.contents)) {
    doc.contents = doc.createNode({}) as YAML.YAMLMap.Parsed;
  }
  return { doc, rawObj: (js as Record<string, unknown>) ?? {} };
}

function writeDocumentAtomically(configPath: string, doc: YAML.Document.Parsed): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenPermissions(dir, true);

  const serialized = doc.toString();
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = `${configPath}.tmp.${suffix}`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, configPath);
    hardenPermissions(configPath, false);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function toYamlServerNodeObject(cfg: DownstreamMcpServerConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    transport: cfg.transport,
    enabled: cfg.enabled,
  };
  if (cfg.transport === "http") {
    if (cfg.url) out.url = cfg.url;
    if (cfg.headers && Object.keys(cfg.headers).length > 0) {
      out.headers = cfg.headers;
    }
  } else {
    if (cfg.command) out.command = cfg.command;
    if (cfg.args && cfg.args.length > 0) {
      out.args = cfg.args;
    }
    if (cfg.env && Object.keys(cfg.env).length > 0) {
      out.env = cfg.env;
    }
  }
  if (cfg.allowTools && cfg.allowTools.length > 0) {
    out.allowTools = cfg.allowTools;
  }
  if (cfg.denyTools && cfg.denyTools.length > 0) {
    out.denyTools = cfg.denyTools;
  }
  out.timeoutMs = cfg.timeoutMs;
  return out;
}

export function readMcpServersRaw(configPath: string): Record<string, DownstreamMcpServerConfig> {
  if (!fs.existsSync(configPath)) return {};
  const { rawObj } = parseConfigDocument(configPath);
  const rawServers = rawObj.mcpServers;
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
    return {};
  }
  const result: Record<string, DownstreamMcpServerConfig> = {};
  for (const [id, entry] of Object.entries(rawServers as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const parsed = DownstreamMcpServerSchema.safeParse({
      ...(entry as Record<string, unknown>),
      id,
    });
    if (parsed.success) {
      result[id] = parsed.data;
    }
  }
  return result;
}

export function readMcpServersForEditor(configPath: string): RedactedMcpServerEditorItem[] {
  const servers = readMcpServersRaw(configPath);
  return Object.values(servers).map((cfg) => ({
    id: cfg.id,
    transport: cfg.transport,
    enabled: cfg.enabled,
    ...(cfg.transport === "http" && cfg.url ? { url: cfg.url } : {}),
    ...(cfg.transport === "stdio" && cfg.command ? { command: cfg.command } : {}),
    args: cfg.args ?? [],
    headerKeys: Object.keys(cfg.headers ?? {}),
    envKeys: Object.keys(cfg.env ?? {}),
    allowTools: cfg.allowTools ?? [],
    denyTools: cfg.denyTools ?? [],
    timeoutMs: cfg.timeoutMs,
  }));
}

export function upsertMcpServerInConfigFile(
  configPath: string,
  input: UpsertMcpServerInput
): DownstreamMcpServerConfig {
  const id = validateMcpServerId(input.id);
  const { doc, rawObj } = parseConfigDocument(configPath);
  const existingMap = readMcpServersRaw(configPath);
  const existing = existingMap[id];

  const transport = input.transport;
  const enabled = typeof input.enabled === "boolean" ? input.enabled : existing?.enabled ?? true;
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isInteger(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : existing?.timeoutMs ?? 120_000;

  const allowTools =
    input.allowTools !== undefined ? cleanStringArray(input.allowTools) : existing?.allowTools;
  const denyTools =
    input.denyTools !== undefined ? cleanStringArray(input.denyTools) : existing?.denyTools;

  let candidate: Record<string, unknown>;
  if (transport === "http") {
    const url = validateHttpUrl(input.url ?? existing?.url ?? "");
    const headers = applySecretPatch(
      existing?.transport === "http" ? existing.headers : undefined,
      input.headersPatch
    );
    candidate = {
      id,
      transport: "http",
      enabled,
      url,
      ...(headers ? { headers } : {}),
      ...(allowTools && allowTools.length > 0 ? { allowTools } : {}),
      ...(denyTools && denyTools.length > 0 ? { denyTools } : {}),
      timeoutMs,
    };
  } else {
    const command = (input.command ?? existing?.command ?? "").trim();
    if (!command) {
      throw new AppError("INVALID_INPUT", "stdio MCP server requires a non-empty command.");
    }
    const args = input.args !== undefined ? cleanStringArray(input.args) : existing?.args ?? [];
    const env = applySecretPatch(
      existing?.transport === "stdio" ? existing.env : undefined,
      input.envPatch
    );
    candidate = {
      id,
      transport: "stdio",
      enabled,
      command,
      args,
      ...(env ? { env } : {}),
      ...(allowTools && allowTools.length > 0 ? { allowTools } : {}),
      ...(denyTools && denyTools.length > 0 ? { denyTools } : {}),
      timeoutMs,
    };
  }

  const parsed = DownstreamMcpServerSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new AppError("INVALID_INPUT", `Invalid MCP server config: ${parsed.error.message}`);
  }

  if (!rawObj.mcpServers || typeof rawObj.mcpServers !== "object" || Array.isArray(rawObj.mcpServers)) {
    doc.set("mcpServers", doc.createNode({}));
  }
  doc.setIn(["mcpServers", id], doc.createNode(toYamlServerNodeObject(parsed.data)));
  writeDocumentAtomically(configPath, doc);
  return parsed.data;
}

export function setMcpServerEnabledInConfigFile(
  configPath: string,
  rawId: string,
  enabled: boolean
): DownstreamMcpServerConfig {
  const id = validateMcpServerId(rawId);
  const { doc } = parseConfigDocument(configPath);
  const existingMap = readMcpServersRaw(configPath);
  const existing = existingMap[id];
  if (!existing) {
    throw new AppError("NOT_FOUND", `MCP server "${id}" not found in config.`);
  }
  const updated: DownstreamMcpServerConfig = { ...existing, enabled };
  doc.setIn(["mcpServers", id, "enabled"], enabled);
  writeDocumentAtomically(configPath, doc);
  return updated;
}

export function deleteMcpServerFromConfigFile(configPath: string, rawId: string): boolean {
  const id = validateMcpServerId(rawId);
  const { doc } = parseConfigDocument(configPath);
  const existingMap = readMcpServersRaw(configPath);
  if (!existingMap[id]) {
    return false;
  }
  doc.deleteIn(["mcpServers", id]);
  writeDocumentAtomically(configPath, doc);
  return true;
}
