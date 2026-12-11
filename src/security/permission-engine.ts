import fs from "node:fs";
import path from "node:path";
import type { PermissionsConfig, ToolExposureMode } from "../config/schema.js";
import { AppError } from "../errors.js";
import { hardenPermissions } from "../transport/oauth-crypto.js";

export type ActionTier = "read" | "write";

export type AuditDecision = "allow" | "deny";

export type PermissionReasonCode =
  | "ENTRY_TIER_MISMATCH"
  | "READ_ONLY_MODE"
  | "DENY_POLICY"
  | "ALLOW_POLICY"
  | "UNKNOWN_ACTION"
  | "ADMIN_TOGGLE";

export interface PermissionEvaluationInput {
  entryTool: string;
  action: string;
  tier: ActionTier;
  secondaryTargets?: string[];
}

export interface PermissionEvaluationResult {
  allowed: boolean;
  reasonCode?: PermissionReasonCode;
  message?: string;
}

export interface ToolAuditEntry {
  ts: string;
  exposureMode: ToolExposureMode;
  entryTool: string;
  action: string;
  tier: ActionTier;
  decision: AuditDecision;
  reasonCode?: PermissionReasonCode;
  durationMs: number;
  isError: boolean;
}

export interface PermissionSnapshot {
  toolExposure: ToolExposureMode;
  readOnlyMode: boolean;
  configReadOnlyMode: boolean;
  runtimeOverride: boolean | null;
  allowActions: string[];
  denyActions: string[];
  auditLog: boolean;
  auditLogPath: string;
  stateFilePath: string;
}

interface PersistedPermissionState {
  readOnlyOverride?: boolean;
  updatedAt?: number;
}

const MAX_AUDIT_BYTES = 5 * 1024 * 1024;
const PERMISSIONS_STATE_FILE = "permissions-state.json";
const AUDIT_LOG_FILE = "tool-audit.jsonl";

/**
 * Linear-time two-pointer glob matcher supporting `*` and `?` (case-insensitive).
 * Immune to ReDoS.
 */
export function matchGlob(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  const s = value.trim().toLowerCase();
  if (!p) return false;

  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") {
    pi++;
  }

  return pi === p.length;
}

export function matchAnyGlob(patterns: readonly string[], value: string): boolean {
  for (const pattern of patterns) {
    if (matchGlob(pattern, value)) return true;
  }
  return false;
}

function sanitizeAuditToken(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 128);
}

function assertNotSymlink(targetPath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new AppError(
        "SYMLINK_NOT_ALLOWED",
        `Refusing to access symlinked security/audit path: ${targetPath}`
      );
    }
    return st;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function readPersistedReadOnlyOverride(stateDir: string): boolean | null {
  const statePath = path.join(stateDir, PERMISSIONS_STATE_FILE);
  const st = assertNotSymlink(statePath);
  if (!st || !st.isFile()) return null;

  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedPermissionState;
    return typeof parsed.readOnlyOverride === "boolean" ? parsed.readOnlyOverride : null;
  } catch {
    return null;
  }
}

export class PermissionEngine {
  private readonly config: PermissionsConfig;
  private readonly stateDir: string;
  private readonly stateFilePath: string;
  private readonly logsDir: string;
  private readonly auditLogPath: string;
  private readOnlyOverride: boolean | null;

  constructor(config: PermissionsConfig, stateDir: string) {
    this.config = {
      ...config,
      allowActions: [...config.allowActions],
      denyActions: [...config.denyActions],
    };
    this.stateDir = path.resolve(stateDir);
    this.stateFilePath = path.join(this.stateDir, PERMISSIONS_STATE_FILE);
    this.logsDir = path.join(this.stateDir, "logs");
    this.auditLogPath = path.join(this.logsDir, AUDIT_LOG_FILE);
    this.readOnlyOverride = readPersistedReadOnlyOverride(this.stateDir);
  }

  getToolExposure(): ToolExposureMode {
    return this.config.toolExposure;
  }

  isReadOnlyMode(): boolean {
    return this.config.readOnlyMode || this.readOnlyOverride === true;
  }

  setReadOnlyOverride(enabled: boolean): PermissionSnapshot {
    assertNotSymlink(this.stateDir);
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    hardenPermissions(this.stateDir, true);
    assertNotSymlink(this.stateFilePath);

    this.readOnlyOverride = enabled;
    const payload: PersistedPermissionState = {
      readOnlyOverride: enabled,
      updatedAt: Date.now(),
    };
    const tmpPath = `${this.stateFilePath}.tmp.${process.pid}`;
    assertNotSymlink(tmpPath);
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    hardenPermissions(tmpPath, false);
    fs.renameSync(tmpPath, this.stateFilePath);
    hardenPermissions(this.stateFilePath, false);

    this.recordAudit({
      entryTool: "admin_ipc",
      action: enabled ? "readonly_on" : "readonly_off",
      tier: "write",
      decision: "allow",
      reasonCode: "ADMIN_TOGGLE",
      durationMs: 0,
      isError: false,
    });

    return this.getSnapshot();
  }

  getSnapshot(): PermissionSnapshot {
    return {
      toolExposure: this.config.toolExposure,
      readOnlyMode: this.isReadOnlyMode(),
      configReadOnlyMode: this.config.readOnlyMode,
      runtimeOverride: this.readOnlyOverride,
      allowActions: [...this.config.allowActions],
      denyActions: [...this.config.denyActions],
      auditLog: this.config.auditLog,
      auditLogPath: this.auditLogPath,
      stateFilePath: this.stateFilePath,
    };
  }

  isStaticallyAllowed(action: string, secondaryTargets?: string[]): boolean {
    const targets = [action, ...(secondaryTargets ?? []).filter((t) => t.trim().length > 0)];
    for (const target of targets) {
      if (matchAnyGlob(this.config.denyActions, target)) {
        return false;
      }
    }
    if (this.config.allowActions.length === 0) {
      return false;
    }
    for (const target of targets) {
      if (!matchAnyGlob(this.config.allowActions, target)) {
        return false;
      }
    }
    return true;
  }

  evaluate(input: PermissionEvaluationInput): PermissionEvaluationResult {
    const { entryTool, action, tier, secondaryTargets } = input;

    if (entryTool === "gemini_use_read" && tier !== "read") {
      return {
        allowed: false,
        reasonCode: "ENTRY_TIER_MISMATCH",
        message: `Action "${action}" requires write privileges and cannot be executed via gemini_use_read. Use gemini_use_write instead.`,
      };
    }

    if (this.isReadOnlyMode() && tier === "write") {
      return {
        allowed: false,
        reasonCode: "READ_ONLY_MODE",
        message: `Action "${action}" blocked because gemini-use is currently in readOnlyMode.`,
      };
    }

    const targets = [action, ...(secondaryTargets ?? []).filter((t) => t.trim().length > 0)];
    for (const target of targets) {
      if (matchAnyGlob(this.config.denyActions, target)) {
        return {
          allowed: false,
          reasonCode: "DENY_POLICY",
          message: `Action "${target}" is denied by permissions.denyActions policy.`,
        };
      }
    }

    if (this.config.allowActions.length === 0) {
      return {
        allowed: false,
        reasonCode: "ALLOW_POLICY",
        message: `Action "${action}" denied: permissions.allowActions is empty (fail-closed).`,
      };
    }

    for (const target of targets) {
      if (!matchAnyGlob(this.config.allowActions, target)) {
        return {
          allowed: false,
          reasonCode: "ALLOW_POLICY",
          message: `Action "${target}" is not permitted by permissions.allowActions policy.`,
        };
      }
    }

    return { allowed: true };
  }

  assertAllowed(input: PermissionEvaluationInput): void {
    const res = this.evaluate(input);
    if (!res.allowed) {
      throw new AppError("PERMISSION_DENIED", res.message ?? `Permission denied for ${input.action}.`, {
        action: input.action,
        entryTool: input.entryTool,
        tier: input.tier,
        reasonCode: res.reasonCode,
      });
    }
  }

  recordAudit(entry: Omit<ToolAuditEntry, "ts" | "exposureMode">): void {
    if (!this.config.auditLog) return;

    try {
      assertNotSymlink(this.stateDir);
      fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
      assertNotSymlink(this.logsDir);
      hardenPermissions(this.logsDir, true);

      const st = assertNotSymlink(this.auditLogPath);
      if (st && st.isFile() && st.size >= MAX_AUDIT_BYTES) {
        const rotatedPath = `${this.auditLogPath}.1`;
        assertNotSymlink(rotatedPath);
        fs.renameSync(this.auditLogPath, rotatedPath);
      }

      const record: ToolAuditEntry = {
        ts: new Date().toISOString(),
        exposureMode: this.config.toolExposure,
        entryTool: sanitizeAuditToken(entry.entryTool),
        action: sanitizeAuditToken(entry.action),
        tier: entry.tier,
        decision: entry.decision,
        ...(entry.reasonCode ? { reasonCode: entry.reasonCode } : {}),
        durationMs: Math.max(0, Math.round(entry.durationMs)),
        isError: entry.isError,
      };

      const line = `${JSON.stringify(record)}\n`;
      const fd = fs.openSync(
        this.auditLogPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
        0o600
      );
      try {
        fs.writeFileSync(fd, line, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      hardenPermissions(this.auditLogPath, false);
    } catch (err) {
      console.error(
        `[gemini-use] failed to write tool audit log:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}
