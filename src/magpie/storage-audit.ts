import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hardenPermissions } from "../transport/oauth-crypto.js";

export type CleanupScope = "all" | "audit" | "db";

export interface ToolAuditEntrySnapshot {
  ts: string;
  entryTool: string;
  action: string;
  tier: "read" | "write";
  decision: "allow" | "deny";
  reasonCode?: string;
  durationMs: number;
  isError: boolean;
}

export interface ToolAuditActionStat {
  action: string;
  count: number;
  errors: number;
  denied: number;
  avgDurationMs: number;
}

export interface ToolAuditSnapshot {
  auditLogExists: boolean;
  totalParsed: number;
  last24hCalls: number;
  readCalls: number;
  writeCalls: number;
  deniedCalls: number;
  errorCalls: number;
  avgDurationMs: number;
  lastCallAt: string | null;
  topActions: ToolAuditActionStat[];
  recent: ToolAuditEntrySnapshot[];
}

export interface LocalStorageSnapshot {
  stateDir: string;
  totalBytes: number;
  cleanableBytes: number;
  protectedBytes: number;
  breakdown: {
    tasksDbBytes: number;
    oauthDbBytes: number;
    auditLogsBytes: number;
    taskLogsBytes: number;
    runtimeTempBytes: number;
    otherProtectedBytes: number;
  };
  counts: {
    runningTasks: number;
    finishedTasks: number;
    runningProcesses: number;
    stoppedProcesses: number;
    shellSessions: number;
    activeOAuthClients: number;
    revokedOAuthClients: number;
    activeOAuthTokens: number;
    cleanableOAuthTokens: number;
    oauthAuditRows: number;
    cleanableLogFiles: number;
  };
}

export interface CleanupResult {
  ok: boolean;
  scope: CleanupScope;
  at: number;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  deletedTasks: number;
  deletedProcesses: number;
  deletedLogFiles: number;
  clearedAuditBytes: number;
  prunedOAuthRows: number;
  message?: string;
}

const AUDIT_TAIL_READ_BYTES = 512 * 1024;
const OAUTH_REPLAY_RETENTION_MS = 24 * 3600 * 1000;
const TRIGGER_LOCK_STALE_MS = 5 * 60 * 1000;

function safeLstat(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) return null;
    return st;
  } catch {
    return null;
  }
}

function fileSizeNoFollow(filePath: string): number {
  const st = safeLstat(filePath);
  return st && st.isFile() ? st.size : 0;
}

function sqliteFamilySize(dbPath: string): number {
  return (
    fileSizeNoFollow(dbPath) +
    fileSizeNoFollow(`${dbPath}-wal`) +
    fileSizeNoFollow(`${dbPath}-shm`)
  );
}

function readTailUtf8(filePath: string, maxBytes: number): string | null {
  const st = safeLstat(filePath);
  if (!st || !st.isFile() || st.size === 0) return null;

  const readLen = Math.min(st.size, maxBytes);
  const startOffset = st.size - readLen;
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (startOffset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function parseAuditLine(line: string): ToolAuditEntrySnapshot | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj.ts !== "string" || typeof obj.action !== "string") return null;
    const tier: "read" | "write" = obj.tier === "write" ? "write" : "read";
    const decision: "allow" | "deny" = obj.decision === "deny" ? "deny" : "allow";
    const durationMs =
      typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs)
        ? Math.max(0, Math.round(obj.durationMs))
        : 0;
    return {
      ts: obj.ts.slice(0, 40),
      entryTool: typeof obj.entryTool === "string" ? obj.entryTool.slice(0, 64) : "unknown",
      action: obj.action.slice(0, 80),
      tier,
      decision,
      ...(typeof obj.reasonCode === "string" ? { reasonCode: obj.reasonCode.slice(0, 48) } : {}),
      durationMs,
      isError: obj.isError === true,
    };
  } catch {
    return null;
  }
}

export function readToolAuditSnapshot(
  stateDir: string,
  maxEntries = 50
): ToolAuditSnapshot {
  const resolvedState = path.resolve(stateDir);
  const auditPath = path.join(resolvedState, "logs", "tool-audit.jsonl");
  const st = safeLstat(auditPath);

  if (!st || !st.isFile()) {
    return {
      auditLogExists: false,
      totalParsed: 0,
      last24hCalls: 0,
      readCalls: 0,
      writeCalls: 0,
      deniedCalls: 0,
      errorCalls: 0,
      avgDurationMs: 0,
      lastCallAt: null,
      topActions: [],
      recent: [],
    };
  }

  let raw: string | null = null;
  try {
    raw = readTailUtf8(auditPath, AUDIT_TAIL_READ_BYTES);
  } catch {
    raw = null;
  }

  if (!raw) {
    return {
      auditLogExists: true,
      totalParsed: 0,
      last24hCalls: 0,
      readCalls: 0,
      writeCalls: 0,
      deniedCalls: 0,
      errorCalls: 0,
      avgDurationMs: 0,
      lastCallAt: null,
      topActions: [],
      recent: [],
    };
  }

  const lines = raw.split(/\r?\n/);
  const entries: ToolAuditEntrySnapshot[] = [];
  const cutoff24h = Date.now() - 24 * 3600 * 1000;
  let last24hCalls = 0;
  let readCalls = 0;
  let writeCalls = 0;
  let deniedCalls = 0;
  let errorCalls = 0;
  let durationSum = 0;

  const actionAgg = new Map<
    string,
    { count: number; errors: number; denied: number; durationSum: number }
  >();

  for (const line of lines) {
    const parsed = parseAuditLine(line);
    if (!parsed) continue;
    entries.push(parsed);

    const tsMs = Date.parse(parsed.ts);
    if (Number.isFinite(tsMs) && tsMs >= cutoff24h) {
      last24hCalls++;
    }
    if (parsed.tier === "write") writeCalls++;
    else readCalls++;
    if (parsed.decision === "deny") deniedCalls++;
    if (parsed.isError) errorCalls++;
    durationSum += parsed.durationMs;

    const agg = actionAgg.get(parsed.action) ?? {
      count: 0,
      errors: 0,
      denied: 0,
      durationSum: 0,
    };
    agg.count++;
    if (parsed.isError) agg.errors++;
    if (parsed.decision === "deny") agg.denied++;
    agg.durationSum += parsed.durationMs;
    actionAgg.set(parsed.action, agg);
  }

  const topActions: ToolAuditActionStat[] = Array.from(actionAgg.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 6)
    .map(([action, agg]) => ({
      action,
      count: agg.count,
      errors: agg.errors,
      denied: agg.denied,
      avgDurationMs: agg.count > 0 ? Math.round(agg.durationSum / agg.count) : 0,
    }));

  const recent = entries.slice(-Math.max(1, maxEntries)).reverse();
  const lastCallAt = recent.length > 0 ? recent[0].ts : null;

  return {
    auditLogExists: true,
    totalParsed: entries.length,
    last24hCalls,
    readCalls,
    writeCalls,
    deniedCalls,
    errorCalls,
    avgDurationMs: entries.length > 0 ? Math.round(durationSum / entries.length) : 0,
    lastCallAt,
    topActions,
    recent,
  };
}

function queryTasksDbCounts(
  tasksDbPath: string
): {
  runningTasks: number;
  finishedTasks: number;
  runningProcesses: number;
  stoppedProcesses: number;
  shellSessions: number;
  activeLogPaths: Set<string>;
} {
  const empty = {
    runningTasks: 0,
    finishedTasks: 0,
    runningProcesses: 0,
    stoppedProcesses: 0,
    shellSessions: 0,
    activeLogPaths: new Set<string>(),
  };
  const st = safeLstat(tasksDbPath);
  if (!st || !st.isFile()) return empty;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(tasksDbPath, { readOnly: true });
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    if (tables.has("tasks")) {
      const rRun = db
        .prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status = 'running'")
        .get() as { cnt: number };
      const rFin = db
        .prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status != 'running'")
        .get() as { cnt: number };
      empty.runningTasks = Number(rRun?.cnt ?? 0);
      empty.finishedTasks = Number(rFin?.cnt ?? 0);
      const activeRows = db
        .prepare("SELECT log_path FROM tasks WHERE status = 'running' AND log_path IS NOT NULL")
        .all() as Array<{ log_path: string }>;
      for (const row of activeRows) {
        if (row.log_path) empty.activeLogPaths.add(path.resolve(row.log_path));
      }
    }

    if (tables.has("processes")) {
      const pRun = db
        .prepare(
          "SELECT COUNT(*) as cnt FROM processes WHERE status IN ('running', 'orphaned_reattached')"
        )
        .get() as { cnt: number };
      const pStop = db
        .prepare("SELECT COUNT(*) as cnt FROM processes WHERE status = 'stopped'")
        .get() as { cnt: number };
      empty.runningProcesses = Number(pRun?.cnt ?? 0);
      empty.stoppedProcesses = Number(pStop?.cnt ?? 0);
      const activeProcRows = db
        .prepare(
          "SELECT log_path FROM processes WHERE status IN ('running', 'orphaned_reattached') AND log_path IS NOT NULL"
        )
        .all() as Array<{ log_path: string }>;
      for (const row of activeProcRows) {
        if (row.log_path) {
          const resolved = path.resolve(row.log_path);
          empty.activeLogPaths.add(resolved);
          empty.activeLogPaths.add(`${resolved}.1`);
        }
      }
    }

    if (tables.has("shell_sessions")) {
      const sCnt = db.prepare("SELECT COUNT(*) as cnt FROM shell_sessions").get() as {
        cnt: number;
      };
      empty.shellSessions = Number(sCnt?.cnt ?? 0);
    }
  } catch {
    // Ignore transient lock or unreadable DB during live polling
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return empty;
}

function queryOAuthDbCounts(oauthDbPath: string): {
  activeOAuthClients: number;
  revokedOAuthClients: number;
  activeOAuthTokens: number;
  cleanableOAuthTokens: number;
  oauthAuditRows: number;
} {
  const empty = {
    activeOAuthClients: 0,
    revokedOAuthClients: 0,
    activeOAuthTokens: 0,
    cleanableOAuthTokens: 0,
    oauthAuditRows: 0,
  };
  const st = safeLstat(oauthDbPath);
  if (!st || !st.isFile()) return empty;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(oauthDbPath, { readOnly: true });
    const now = Date.now();
    const replayCutoff = now - OAUTH_REPLAY_RETENTION_MS;
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    if (tables.has("oauth_clients")) {
      const cAct = db
        .prepare("SELECT COUNT(*) as cnt FROM oauth_clients WHERE revoked_at IS NULL")
        .get() as { cnt: number };
      const cRev = db
        .prepare("SELECT COUNT(*) as cnt FROM oauth_clients WHERE revoked_at IS NOT NULL")
        .get() as { cnt: number };
      empty.activeOAuthClients = Number(cAct?.cnt ?? 0);
      empty.revokedOAuthClients = Number(cRev?.cnt ?? 0);
    }

    if (tables.has("oauth_tokens")) {
      const tAct = db
        .prepare(
          "SELECT COUNT(*) as cnt FROM oauth_tokens WHERE revoked_at IS NULL AND expires_at > ?"
        )
        .get(now) as { cnt: number };
      const tClean = db
        .prepare(
          "SELECT COUNT(*) as cnt FROM oauth_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)"
        )
        .get(replayCutoff, replayCutoff) as { cnt: number };
      empty.activeOAuthTokens = Number(tAct?.cnt ?? 0);
      empty.cleanableOAuthTokens = Number(tClean?.cnt ?? 0);
    }

    if (tables.has("oauth_audit_log")) {
      const aCnt = db.prepare("SELECT COUNT(*) as cnt FROM oauth_audit_log").get() as {
        cnt: number;
      };
      empty.oauthAuditRows = Number(aCnt?.cnt ?? 0);
    }
  } catch {
    // Ignore transient lock
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return empty;
}

export function inspectLocalStorage(stateDir: string): LocalStorageSnapshot {
  const resolvedState = path.resolve(stateDir);
  const tasksDbPath = path.join(resolvedState, "tasks.db");
  const oauthDbPath = path.join(resolvedState, "oauth.db");
  const logsDir = path.join(resolvedState, "logs");
  const runDir = path.join(resolvedState, "run");

  const tasksDbBytes = sqliteFamilySize(tasksDbPath);
  const oauthDbBytes = sqliteFamilySize(oauthDbPath);
  const auditLogsBytes =
    fileSizeNoFollow(path.join(logsDir, "tool-audit.jsonl")) +
    fileSizeNoFollow(path.join(logsDir, "tool-audit.jsonl.1"));

  const taskCounts = queryTasksDbCounts(tasksDbPath);
  const oauthCounts = queryOAuthDbCounts(oauthDbPath);

  let taskLogsBytes = 0;
  let cleanableTaskLogsBytes = 0;
  let cleanableLogFiles = 0;

  const logsSt = safeLstat(logsDir);
  if (logsSt && logsSt.isDirectory()) {
    try {
      for (const entry of fs.readdirSync(logsDir)) {
        if (entry === "tool-audit.jsonl" || entry === "tool-audit.jsonl.1") continue;
        const fullPath = path.join(logsDir, entry);
        const size = fileSizeNoFollow(fullPath);
        if (size <= 0) continue;
        taskLogsBytes += size;
        if (!taskCounts.activeLogPaths.has(path.resolve(fullPath))) {
          cleanableTaskLogsBytes += size;
          cleanableLogFiles++;
        }
      }
    } catch {
      // ignore
    }
  }

  let runtimeTempBytes = 0;
  let cleanableRuntimeBytes = 0;
  const runSt = safeLstat(runDir);
  if (runSt && runSt.isDirectory()) {
    const staleCutoff = Date.now() - TRIGGER_LOCK_STALE_MS;
    try {
      for (const entry of fs.readdirSync(runDir)) {
        const fullPath = path.join(runDir, entry);
        const st = safeLstat(fullPath);
        if (!st || !st.isFile()) continue;
        runtimeTempBytes += st.size;
        if (entry.startsWith("magpie-trigger-") && entry.endsWith(".lock") && st.mtimeMs < staleCutoff) {
          cleanableRuntimeBytes += st.size;
        }
      }
    } catch {
      // ignore
    }
  }

  let otherProtectedBytes = 0;
  const stateSt = safeLstat(resolvedState);
  if (stateSt && stateSt.isDirectory()) {
    const knownTopLevel = new Set([
      "tasks.db",
      "tasks.db-wal",
      "tasks.db-shm",
      "oauth.db",
      "oauth.db-wal",
      "oauth.db-shm",
      "logs",
      "run",
    ]);
    try {
      for (const entry of fs.readdirSync(resolvedState)) {
        if (knownTopLevel.has(entry)) continue;
        otherProtectedBytes += fileSizeNoFollow(path.join(resolvedState, entry));
      }
    } catch {
      // ignore
    }
  }

  const totalBytes =
    tasksDbBytes +
    oauthDbBytes +
    auditLogsBytes +
    taskLogsBytes +
    runtimeTempBytes +
    otherProtectedBytes;

  const cleanableBytes = auditLogsBytes + cleanableTaskLogsBytes + cleanableRuntimeBytes;
  const protectedBytes = Math.max(0, totalBytes - cleanableBytes);

  return {
    stateDir: resolvedState,
    totalBytes,
    cleanableBytes,
    protectedBytes,
    breakdown: {
      tasksDbBytes,
      oauthDbBytes,
      auditLogsBytes,
      taskLogsBytes,
      runtimeTempBytes,
      otherProtectedBytes,
    },
    counts: {
      runningTasks: taskCounts.runningTasks,
      finishedTasks: taskCounts.finishedTasks,
      runningProcesses: taskCounts.runningProcesses,
      stoppedProcesses: taskCounts.stoppedProcesses,
      shellSessions: taskCounts.shellSessions,
      activeOAuthClients: oauthCounts.activeOAuthClients,
      revokedOAuthClients: oauthCounts.revokedOAuthClients,
      activeOAuthTokens: oauthCounts.activeOAuthTokens,
      cleanableOAuthTokens: oauthCounts.cleanableOAuthTokens,
      oauthAuditRows: oauthCounts.oauthAuditRows,
      cleanableLogFiles,
    },
  };
}

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function cleanupHistoricalData(
  stateDir: string,
  scope: CleanupScope = "all"
): CleanupResult {
  const resolvedState = path.resolve(stateDir);
  const logsDir = path.join(resolvedState, "logs");
  const runDir = path.join(resolvedState, "run");
  const tasksDbPath = path.join(resolvedState, "tasks.db");
  const oauthDbPath = path.join(resolvedState, "oauth.db");

  const before = inspectLocalStorage(resolvedState);
  let deletedTasks = 0;
  let deletedProcesses = 0;
  let deletedLogFiles = 0;
  let clearedAuditBytes = 0;
  let prunedOAuthRows = 0;

  try {
    // 1. Audit log cleanup (truncate active file in-place to preserve 0600 permissions + remove rotated .1)
    if (scope === "all" || scope === "audit") {
      const auditPath = path.join(logsDir, "tool-audit.jsonl");
      const rotatedPath = path.join(logsDir, "tool-audit.jsonl.1");

      const stMain = safeLstat(auditPath);
      if (stMain && stMain.isFile() && stMain.size > 0) {
        clearedAuditBytes += stMain.size;
        fs.truncateSync(auditPath, 0);
        hardenPermissions(auditPath, false);
      }

      const stRot = safeLstat(rotatedPath);
      if (stRot && stRot.isFile()) {
        clearedAuditBytes += stRot.size;
        fs.rmSync(rotatedPath, { force: true });
      }
    }

    // 2. Historical DB & task/process log cleanup (never touches running tasks/processes or active OAuth creds)
    if (scope === "all" || scope === "db") {
      const activeLogPaths = new Set<string>();

      const tasksSt = safeLstat(tasksDbPath);
      if (tasksSt && tasksSt.isFile()) {
        const db = new DatabaseSync(tasksDbPath);
        try {
          db.exec("PRAGMA busy_timeout = 5000;");
          const tables = new Set(
            (
              db
                .prepare("SELECT name FROM sqlite_master WHERE type='table'")
                .all() as Array<{ name: string }>
            ).map((r) => r.name)
          );

          if (tables.has("tasks")) {
            const activeTasks = db
              .prepare("SELECT log_path FROM tasks WHERE status = 'running' AND log_path IS NOT NULL")
              .all() as Array<{ log_path: string }>;
            for (const row of activeTasks) {
              if (row.log_path) activeLogPaths.add(path.resolve(row.log_path));
            }

            const finishedRows = db
              .prepare("SELECT task_id, log_path FROM tasks WHERE status != 'running'")
              .all() as Array<{ task_id: string; log_path: string }>;
            const delTask = db.prepare("DELETE FROM tasks WHERE task_id = ?");
            for (const row of finishedRows) {
              const res = delTask.run(row.task_id);
              deletedTasks += Number(res.changes ?? 0);
              if (
                row.log_path &&
                isPathInsideDir(row.log_path, logsDir) &&
                !activeLogPaths.has(path.resolve(row.log_path))
              ) {
                const st = safeLstat(row.log_path);
                if (st && st.isFile()) {
                  fs.rmSync(row.log_path, { force: true });
                  deletedLogFiles++;
                }
              }
            }
          }

          if (tables.has("processes")) {
            const activeProcs = db
              .prepare(
                "SELECT log_path FROM processes WHERE status IN ('running', 'orphaned_reattached') AND log_path IS NOT NULL"
              )
              .all() as Array<{ log_path: string }>;
            for (const row of activeProcs) {
              if (row.log_path) {
                const resolved = path.resolve(row.log_path);
                activeLogPaths.add(resolved);
                activeLogPaths.add(`${resolved}.1`);
              }
            }

            const stoppedRows = db
              .prepare("SELECT id, log_path FROM processes WHERE status = 'stopped'")
              .all() as Array<{ id: string; log_path: string }>;
            const delProc = db.prepare("DELETE FROM processes WHERE id = ?");
            for (const row of stoppedRows) {
              const res = delProc.run(row.id);
              deletedProcesses += Number(res.changes ?? 0);
              for (const candidate of [row.log_path, row.log_path ? `${row.log_path}.1` : ""]) {
                if (
                  candidate &&
                  isPathInsideDir(candidate, logsDir) &&
                  !activeLogPaths.has(path.resolve(candidate))
                ) {
                  const st = safeLstat(candidate);
                  if (st && st.isFile()) {
                    fs.rmSync(candidate, { force: true });
                    deletedLogFiles++;
                  }
                }
              }
            }
          }

          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          db.exec("VACUUM;");
        } finally {
          db.close();
        }
      }

      // Remove orphaned task/process log files in logsDir (excluding tool-audit.jsonl* and active logs)
      const logsSt = safeLstat(logsDir);
      if (logsSt && logsSt.isDirectory()) {
        for (const entry of fs.readdirSync(logsDir)) {
          if (entry === "tool-audit.jsonl" || entry === "tool-audit.jsonl.1") continue;
          const fullPath = path.resolve(logsDir, entry);
          if (activeLogPaths.has(fullPath)) continue;
          const st = safeLstat(fullPath);
          if (st && st.isFile()) {
            fs.rmSync(fullPath, { force: true });
            deletedLogFiles++;
          }
        }
      }

      // Prune only expired/revoked OAuth history & oauth_audit_log (NEVER active clients/tokens)
      const oauthSt = safeLstat(oauthDbPath);
      if (oauthSt && oauthSt.isFile()) {
        const db = new DatabaseSync(oauthDbPath);
        try {
          db.exec("PRAGMA busy_timeout = 5000;");
          const replayCutoff = Date.now() - OAUTH_REPLAY_RETENTION_MS;
          const tables = new Set(
            (
              db
                .prepare("SELECT name FROM sqlite_master WHERE type='table'")
                .all() as Array<{ name: string }>
            ).map((r) => r.name)
          );

          if (tables.has("oauth_tokens")) {
            const rTok = db
              .prepare(
                "DELETE FROM oauth_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)"
              )
              .run(replayCutoff, replayCutoff);
            prunedOAuthRows += Number(rTok.changes ?? 0);
          }

          if (tables.has("oauth_clients") && tables.has("oauth_tokens")) {
            const rCli = db
              .prepare(
                "DELETE FROM oauth_clients WHERE revoked_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oauth_clients.client_id)"
              )
              .run();
            prunedOAuthRows += Number(rCli.changes ?? 0);
          }

          if (tables.has("oauth_audit_log")) {
            const rAud = db.prepare("DELETE FROM oauth_audit_log").run();
            prunedOAuthRows += Number(rAud.changes ?? 0);
          }

          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          db.exec("VACUUM;");
        } finally {
          db.close();
        }
      }

      // Prune stale trigger lock files
      const runSt = safeLstat(runDir);
      if (runSt && runSt.isDirectory()) {
        const staleCutoff = Date.now() - TRIGGER_LOCK_STALE_MS;
        for (const entry of fs.readdirSync(runDir)) {
          if (!entry.startsWith("magpie-trigger-") || !entry.endsWith(".lock")) continue;
          const fullPath = path.join(runDir, entry);
          const st = safeLstat(fullPath);
          if (st && st.isFile() && st.mtimeMs < staleCutoff) {
            fs.rmSync(fullPath, { force: true });
          }
        }
      }
    }

    const after = inspectLocalStorage(resolvedState);
    const freedBytes = Math.max(0, before.totalBytes - after.totalBytes);

    return {
      ok: true,
      scope,
      at: Date.now(),
      beforeBytes: before.totalBytes,
      afterBytes: after.totalBytes,
      freedBytes,
      deletedTasks,
      deletedProcesses,
      deletedLogFiles,
      clearedAuditBytes,
      prunedOAuthRows,
    };
  } catch (err) {
    const after = inspectLocalStorage(resolvedState);
    return {
      ok: false,
      scope,
      at: Date.now(),
      beforeBytes: before.totalBytes,
      afterBytes: after.totalBytes,
      freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
      deletedTasks,
      deletedProcesses,
      deletedLogFiles,
      clearedAuditBytes,
      prunedOAuthRows,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
