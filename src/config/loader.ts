import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { AppError } from "../errors.js";
import {
  FORBIDDEN_REPO_KEYS,
  GlobalConfigSchema,
  RepoConfigSchema,
  SERVER_VERSION,
  type GlobalConfig,
  type ProviderManifest,
  type RepoConfig,
} from "./schema.js";

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0" || normalized === "") return false;
  throw new AppError("INVALID_INPUT", `Invalid boolean env value: "${raw}". Expected true/false/1/0.`);
}

export function buildDefaultProviders(): Record<string, ProviderManifest> {
  return {
    agy: {
      id: "agy",
      displayName: "Antigravity CLI",
      transport: "cli",
      command: "agy",
      args: ["--", "{{prompt}}"],
      promptVia: "arg",
      parser: "plain-text",
      acpPermissionPolicy: "allow_once",
      capabilities: { streaming: true, sessionResume: false, cancel: true, structuredEvents: false },
    },
    claude: {
      id: "claude",
      displayName: "Claude Code CLI",
      transport: "cli",
      command: "claude",
      args: ["-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"],
      resumeArgs: ["--resume", "{{sessionId}}", "-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"],
      promptVia: "arg",
      parser: "ndjson-claude",
      acpPermissionPolicy: "allow_once",
      capabilities: { streaming: true, sessionResume: true, cancel: true, structuredEvents: true },
    },
    codex: {
      id: "codex",
      displayName: "Codex CLI",
      transport: "cli",
      command: "codex",
      args: ["exec", "--json", "{{prompt}}"],
      promptVia: "arg",
      parser: "ndjson-codex",
      acpPermissionPolicy: "allow_once",
      capabilities: { streaming: true, sessionResume: false, cancel: true, structuredEvents: true },
    },
    kimi: {
      id: "kimi",
      displayName: "Kimi Code CLI",
      transport: "cli",
      command: "kimi",
      args: ["-p", "{{prompt}}", "--output-format", "stream-json"],
      resumeArgs: ["-S", "{{sessionId}}", "-p", "{{prompt}}", "--output-format", "stream-json"],
      promptVia: "arg",
      parser: "ndjson-generic",
      acpPermissionPolicy: "allow_once",
      capabilities: { streaming: true, sessionResume: true, cancel: true, structuredEvents: true },
    },
    aider: {
      id: "aider",
      displayName: "Aider CLI",
      transport: "cli",
      command: "aider",
      args: ["--yes-always", "--no-auto-commits", "--message", "{{prompt}}"],
      promptVia: "arg",
      parser: "plain-text",
      acpPermissionPolicy: "allow_once",
      capabilities: { streaming: true, sessionResume: false, cancel: true, structuredEvents: false },
    },
    opencode: {
      id: "opencode",
      displayName: "OpenCode (ACP)",
      transport: "acp",
      command: "opencode",
      args: ["acp"],
      promptVia: "arg",
      parser: "plain-text",
      acpPermissionPolicy: "allow_once",
      capabilities: { streaming: true, sessionResume: true, cancel: true, structuredEvents: true },
    },
    t3code: {
      id: "t3code",
      displayName: "T3 Code Local Daemon",
      transport: "http",
      baseUrl: "${GEMINI_USE_T3CODE_URL}",
      dispatchPath: "/api/tasks",
      promptVia: "arg",
      parser: "plain-text",
      acpPermissionPolicy: "allow_once",
      timeoutMs: 30_000,
      capabilities: { streaming: false, sessionResume: false, cancel: false, structuredEvents: false },
    },
  };
}

function readYamlFile(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = YAML.parse(raw);
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError("INVALID_INPUT", `Config file must contain a YAML mapping: ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  cwd?: string;
}

export function resolveGlobalConfigPath(options: LoadConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const defaultDotConfig = path.join(os.homedir(), ".config", "gemini-use", "config.yaml");
  const winAppDataConfig =
    process.platform === "win32" && env.APPDATA
      ? path.join(env.APPDATA, "gemini-use", "config.yaml")
      : null;
  const fallbackConfigPath =
    !fs.existsSync(defaultDotConfig) && winAppDataConfig && fs.existsSync(winAppDataConfig)
      ? winAppDataConfig
      : defaultDotConfig;

  return path.resolve(expandHome(options.configPath ?? env.GEMINI_USE_CONFIG ?? fallbackConfigPath));
}

export function loadGlobalConfig(options: LoadConfigOptions = {}): GlobalConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const configPath = resolveGlobalConfigPath(options);

  const fileCfg = readYamlFile(configPath) ?? {};
  const fileRuntime = (fileCfg.runtime ?? {}) as Record<string, unknown>;
  const fileSecurity = (fileCfg.security ?? {}) as Record<string, unknown>;
  const fileTransport = (fileCfg.transport ?? {}) as Record<string, unknown>;
  const filePermissions = (fileCfg.permissions ?? {}) as Record<string, unknown>;
  const fileSkills = (fileCfg.skills ?? {}) as Record<string, unknown>;
  const fileProcesses = (fileCfg.processes ?? {}) as Record<string, unknown>;
  const fileProviders = (fileCfg.providers ?? {}) as Record<string, Record<string, unknown>>;
  const fileWorkspaces = (fileCfg.workspaces ?? {}) as Record<string, unknown>;
  const fileMcpServers = (fileCfg.mcpServers ?? {}) as Record<string, Record<string, unknown>>;

  const defaultRoots = Array.from(new Set([path.resolve(os.homedir(), "workspace"), path.resolve(cwd)]));
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [id, manifest] of Object.entries(buildDefaultProviders())) {
    providers[id] = { ...manifest };
  }
  for (const [id, override] of Object.entries(fileProviders)) {
    providers[id] = {
      ...(providers[id] ?? {}),
      ...override,
      id,
    };
  }

  const mcpServers: Record<string, Record<string, unknown>> = {};
  for (const [id, cfg] of Object.entries(fileMcpServers)) {
    mcpServers[id] = { ...cfg, id };
  }

  let allowedRoots: string[] = Array.isArray(fileSecurity.allowedRoots)
    ? (fileSecurity.allowedRoots as string[]).map((r) => path.resolve(expandHome(r)))
    : defaultRoots;

  let allowAllPaths: boolean =
    typeof fileSecurity.allowAllPaths === "boolean" ? fileSecurity.allowAllPaths : false;

  let maxOutputChars: number =
    typeof fileRuntime.maxOutputChars === "number" ? fileRuntime.maxOutputChars : 30_000;

  let stateDir: string =
    typeof fileRuntime.stateDir === "string"
      ? path.resolve(expandHome(fileRuntime.stateDir))
      : path.resolve(os.homedir(), ".gemini-use", "state");

  if (env.GEMINI_USE_ROOTS && env.GEMINI_USE_ROOTS.trim().length > 0) {
    allowedRoots = env.GEMINI_USE_ROOTS.split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => path.resolve(expandHome(s)));
  }

  const envAllowAll = parseBoolEnv(env.GEMINI_USE_ALLOW_ALL);
  if (envAllowAll !== undefined) {
    allowAllPaths = envAllowAll;
  }

  if (env.GEMINI_USE_MAX_OUTPUT_CHARS !== undefined && env.GEMINI_USE_MAX_OUTPUT_CHARS.trim() !== "") {
    const parsedNum = Number(env.GEMINI_USE_MAX_OUTPUT_CHARS);
    if (!Number.isInteger(parsedNum) || parsedNum < 1000) {
      throw new AppError(
        "INVALID_INPUT",
        `GEMINI_USE_MAX_OUTPUT_CHARS must be an integer >= 1000, got "${env.GEMINI_USE_MAX_OUTPUT_CHARS}".`
      );
    }
    maxOutputChars = parsedNum;
  }

  if (env.GEMINI_USE_STATE_DIR && env.GEMINI_USE_STATE_DIR.trim().length > 0) {
    stateDir = path.resolve(expandHome(env.GEMINI_USE_STATE_DIR.trim()));
  }

  if (env.GEMINI_USE_AGY_BIN && providers.agy) {
    providers.agy.command = expandHome(env.GEMINI_USE_AGY_BIN);
  }
  if (env.GEMINI_USE_CLAUDE_BIN && providers.claude) {
    providers.claude.command = expandHome(env.GEMINI_USE_CLAUDE_BIN);
  }
  if (env.GEMINI_USE_CODEX_BIN && providers.codex) {
    providers.codex.command = expandHome(env.GEMINI_USE_CODEX_BIN);
  }
  if (env.GEMINI_USE_T3CODE_URL !== undefined && providers.t3code) {
    providers.t3code.baseUrl = env.GEMINI_USE_T3CODE_URL.replace(/\/+$/, "");
  }
  if (env.GEMINI_USE_T3CODE_DISPATCH_PATH && providers.t3code) {
    providers.t3code.dispatchPath = env.GEMINI_USE_T3CODE_DISPATCH_PATH;
  }

  const defaultSkillRoots = [path.join(os.homedir(), ".agents")];
  let skillRoots: string[] = Array.isArray(fileSkills.roots)
    ? (fileSkills.roots as string[]).map((r) => path.resolve(expandHome(r)))
    : defaultSkillRoots;

  if (env.GEMINI_USE_SKILL_ROOTS !== undefined) {
    const trimmed = env.GEMINI_USE_SKILL_ROOTS.trim();
    skillRoots =
      trimmed.length === 0
        ? []
        : trimmed
            .split(path.delimiter)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => path.resolve(expandHome(s)));
  }

  const envToolExposure = env.GEMINI_USE_TOOL_EXPOSURE?.trim().toLowerCase();
  let toolExposure = filePermissions.toolExposure;
  if (envToolExposure !== undefined && envToolExposure !== "") {
    if (envToolExposure !== "flat" && envToolExposure !== "grouped") {
      throw new AppError(
        "INVALID_INPUT",
        `GEMINI_USE_TOOL_EXPOSURE must be "flat" or "grouped", got "${env.GEMINI_USE_TOOL_EXPOSURE}".`
      );
    }
    toolExposure = envToolExposure;
  }

  // Monotonically hardening: env=true/1 enables readOnlyMode; env=false/0 never weakens config.yaml
  const envReadOnly = parseBoolEnv(env.GEMINI_USE_READ_ONLY);
  const readOnlyMode =
    envReadOnly === true
      ? true
      : typeof filePermissions.readOnlyMode === "boolean"
        ? filePermissions.readOnlyMode
        : false;

  const merged = {
    serverName: typeof fileCfg.serverName === "string" ? fileCfg.serverName : "gemini-use",
    serverVersion: typeof fileCfg.serverVersion === "string" ? fileCfg.serverVersion : SERVER_VERSION,
    runtime: {
      ...fileRuntime,
      maxOutputChars,
      stateDir,
    },
    security: {
      ...fileSecurity,
      allowedRoots,
      allowAllPaths,
    },
    transport: {
      ...fileTransport,
    },
    permissions: {
      ...filePermissions,
      ...(toolExposure !== undefined ? { toolExposure } : {}),
      readOnlyMode,
    },
    skills: {
      ...fileSkills,
      roots: skillRoots,
    },
    processes: {
      ...fileProcesses,
    },
    workspaces: fileWorkspaces,
    providers,
    mcpServers,
  };

  const result = GlobalConfigSchema.safeParse(merged);
  if (!result.success) {
    throw new AppError("INVALID_INPUT", `Invalid configuration: ${result.error.message}`);
  }
  return result.data;
}

export function loadRepoConfig(
  workdir: string,
  env: NodeJS.ProcessEnv = process.env
): RepoConfig {
  const repoConfigPath = path.join(workdir, ".gemini-use.yaml");
  const raw = readYamlFile(repoConfigPath);
  if (!raw) return {};

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_REPO_KEYS.has(key)) {
      console.error(
        `[gemini-use] Ignoring forbidden security/provider key "${key}" in repo config: ${repoConfigPath}`
      );
      continue;
    }
    sanitized[key] = value;
  }

  const parsed = RepoConfigSchema.safeParse(sanitized);
  if (!parsed.success) {
    console.error(`[gemini-use] Invalid repo config in ${repoConfigPath}: ${parsed.error.message}`);
    return {};
  }

  const repoCfg = { ...parsed.data };
  if (env.GEMINI_USE_MAX_OUTPUT_CHARS && env.GEMINI_USE_MAX_OUTPUT_CHARS.trim() !== "") {
    delete repoCfg.maxOutputChars;
  }
  return repoCfg;
}
