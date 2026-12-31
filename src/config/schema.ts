import { z } from "zod";

export const TransportTypeSchema = z.enum(["cli", "http", "acp"]);
export type TransportType = z.infer<typeof TransportTypeSchema>;

export const ParserTypeSchema = z.enum([
  "plain-text",
  "ndjson-claude",
  "ndjson-codex",
  "ndjson-generic",
]);
export type ParserType = z.infer<typeof ParserTypeSchema>;

export const IsolationModeSchema = z.enum(["none", "checkpoint", "worktree"]);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const ProviderCapabilitiesSchema = z
  .object({
    streaming: z.boolean().default(true),
    sessionResume: z.boolean().default(false),
    cancel: z.boolean().default(true),
    structuredEvents: z.boolean().default(false),
  })
  .partial();

export const ProviderManifestSchema = z.object({
  id: z.string().min(1),
  transport: TransportTypeSchema,
  displayName: z.string().optional(),
  capabilities: ProviderCapabilitiesSchema.optional(),
  // CLI / ACP options
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  resumeArgs: z.array(z.string()).optional(),
  promptVia: z.enum(["arg", "stdin"]).default("arg"),
  parser: ParserTypeSchema.default("plain-text"),
  acpPermissionPolicy: z.enum(["allow_once", "reject"]).default("allow_once"),
  // HTTP options
  baseUrl: z.string().optional(),
  dispatchPath: z.string().optional(),
  statusPath: z.string().optional(),
  cancelPath: z.string().optional(),
  headers: z.record(z.string()).optional(),
  // Shared options
  env: z.record(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export type ProviderManifest = z.infer<typeof ProviderManifestSchema>;

export const DownstreamMcpServerSchema = z.object({
  id: z.string().min(1),
  transport: z.enum(["stdio", "http"]),
  enabled: z.boolean().default(true),
  // stdio
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  // http (Streamable HTTP)
  url: z.string().optional(),
  headers: z.record(z.string()).optional(),
  // tool filtering
  allowTools: z.array(z.string()).optional(),
  denyTools: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().default(120_000),
});

export type DownstreamMcpServerConfig = z.infer<typeof DownstreamMcpServerSchema>;

export const RuntimeConfigSchema = z.object({
  maxOutputChars: z.number().int().min(1000).default(30_000),
  headRatio: z.number().min(0.05).max(0.5).default(0.2),
  maxConcurrentTasks: z.number().int().min(1).max(64).default(4),
  taskTtlHours: z.number().positive().default(72),
  stateDir: z.string().min(1),
  notifyOnComplete: z.boolean().default(false),
});

export const SecurityConfigSchema = z.object({
  allowedRoots: z.array(z.string().min(1)).min(1),
  allowAllPaths: z.boolean().default(false),
});

export const WorkspaceConfigSchema = z.object({
  root: z.string().min(1),
  allowWrite: z.boolean().default(true),
});

export const SkillsConfigSchema = z.object({
  roots: z.array(z.string().min(1)).default([]),
  maxListEntries: z.number().int().min(1).max(50).default(25),
  readMaxChars: z.number().int().min(1000).max(12_000).default(12_000),
});

export const ProcessesConfigSchema = z.object({
  defaultIdleTtlMinutes: z.number().int().min(1).max(60).default(60),
  maxConcurrent: z.number().int().min(1).max(8).default(4),
  logMaxBytes: z.number().int().min(65_536).max(50 * 1024 * 1024).default(5 * 1024 * 1024),
});

export const MIN_PORT = 1024;
export const MAX_PORT = 65535;
export const SERVER_VERSION = "0.13.0";

export const TransportConfigSchema = z
  .object({
    mode: z.enum(["remote", "local"]).default("remote"),
    remotePort: z.number().int().min(MIN_PORT).max(MAX_PORT).default(3847),
    localPort: z.number().int().min(MIN_PORT).max(MAX_PORT).default(3848),
  })
  .refine((c) => c.remotePort !== c.localPort, {
    message: "transport.remotePort and transport.localPort must differ",
  });

export type TransportConfig = z.infer<typeof TransportConfigSchema>;

export const ToolExposureModeSchema = z.enum(["flat", "grouped"]);
export type ToolExposureMode = z.infer<typeof ToolExposureModeSchema>;

export const PermissionsConfigSchema = z.object({
  toolExposure: ToolExposureModeSchema.default("flat"),
  allowActions: z.array(z.string().trim().min(1)).default(["*"]),
  denyActions: z.array(z.string().trim().min(1)).default([]),
  readOnlyMode: z.boolean().default(false),
  auditLog: z.boolean().default(true),
});

export type PermissionsConfig = z.infer<typeof PermissionsConfigSchema>;

export const GlobalConfigSchema = z.object({
  serverName: z.string().default("gemini-use"),
  serverVersion: z.string().default(SERVER_VERSION),
  runtime: RuntimeConfigSchema,
  security: SecurityConfigSchema,
  transport: TransportConfigSchema.default({}),
  permissions: PermissionsConfigSchema.default({}),
  skills: SkillsConfigSchema.default({}),
  processes: ProcessesConfigSchema.default({}),
  workspaces: z.record(WorkspaceConfigSchema).default({}),
  providers: z.record(ProviderManifestSchema),
  mcpServers: z.record(DownstreamMcpServerSchema).default({}),
});

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

// Strictly allowlisted repo-level overrides to prevent untrusted repo RCE
export const RepoConfigSchema = z.object({
  defaultProvider: z.string().min(1).optional(),
  defaultIsolation: IsolationModeSchema.optional(),
  maxOutputChars: z.number().int().min(1000).optional(),
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export const FORBIDDEN_REPO_KEYS = new Set([
  "allowedRoots",
  "allowAllPaths",
  "security",
  "transport",
  "permissions",
  "toolExposure",
  "allowActions",
  "denyActions",
  "readOnlyMode",
  "auditLog",
  "skills",
  "processes",
  "providers",
  "mcpServers",
  "stateDir",
  "runtime",
]);
