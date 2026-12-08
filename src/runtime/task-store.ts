import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type TaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "orphaned";

export type ManagedProcessStatus = "running" | "stopped" | "orphaned_reattached";

export type ManagedProcessStopReason = "manual_stop" | "crashed" | "idle_ttl_expired";

export interface ProcessRecord {
  id: string;
  pid: number | null;
  pgid: number | null;
  start_time: string | null;
  cwd: string;
  command: string;
  args_json: string | null;
  cmd_fingerprint: string;
  health_check: string | null;
  idle_ttl_ms: number | null;
  log_path: string;
  log_generation: number;
  status: ManagedProcessStatus;
  stop_reason: ManagedProcessStopReason | null;
  started_at: number;
  last_active_at: number;
  stopped_at: number | null;
}

export interface TaskRecord {
  task_id: string;
  provider_id: string;
  transport: string;
  workdir: string;
  prompt: string;
  status: TaskStatus;
  pid: number | null;
  pgid: number | null;
  process_cmd: string | null;
  external_id: string | null;
  session_id: string | null;
  checkpoint_id: string | null;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  exit_code: number | null;
  log_path: string;
  started_at: number;
  finished_at: number | null;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  task_id         TEXT PRIMARY KEY,
  provider_id     TEXT NOT NULL,
  transport       TEXT NOT NULL,
  workdir         TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','timed_out','orphaned')),
  pid             INTEGER,
  pgid            INTEGER,
  process_cmd     TEXT,
  external_id     TEXT,
  session_id      TEXT,
  checkpoint_id   TEXT,
  worktree_path   TEXT,
  worktree_branch TEXT,
  exit_code       INTEGER,
  log_path        TEXT NOT NULL,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_started ON tasks(status, started_at DESC);
CREATE TABLE IF NOT EXISTS shell_sessions (
  session_id      TEXT PRIMARY KEY,
  cwd             TEXT NOT NULL,
  updated_at      INTEGER NOT NULL
);
`;

async function isPidStillMatching(pid: number, expectedCmd: string | null): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (!expectedCmd) return true;
  const baseExpected = path.basename(expectedCmd).toLowerCase();

  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { timeout: 3_000, windowsHide: true }
      );
      const actual = stdout.trim().toLowerCase();
      if (!actual || actual.includes("no tasks are running")) return false;
      return actual.includes(baseExpected.replace(/\.(exe|cmd|bat)$/i, ""));
    }

    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
      timeout: 3_000,
    });
    const actual = stdout.trim();
    if (!actual) return false;
    return (
      actual.toLowerCase().includes(expectedCmd.toLowerCase()) ||
      actual.toLowerCase().includes(baseExpected)
    );
  } catch {
    return false;
  }
}

export class TaskStore {
  readonly dbPath: string;
  readonly logsDir: string;
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.logsDir = path.join(stateDir, "logs");
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.dbPath = path.join(stateDir, "tasks.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
    this.migrateColumns();
    this.migrateSchemaVersion();
  }

  private migrateSchemaVersion(): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db.prepare("PRAGMA user_version;").get() as { user_version: number } | undefined;
      const version = Number(row?.user_version ?? 0);
      if (version < 1) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS processes (
            id              TEXT PRIMARY KEY,
            pid             INTEGER,
            pgid            INTEGER,
            start_time      TEXT,
            cwd             TEXT NOT NULL,
            command         TEXT NOT NULL,
            args_json       TEXT,
            cmd_fingerprint TEXT NOT NULL,
            health_check    TEXT,
            idle_ttl_ms     INTEGER,
            log_path        TEXT NOT NULL,
            log_generation  INTEGER NOT NULL DEFAULT 1,
            status          TEXT NOT NULL CHECK (status IN ('running','stopped','orphaned_reattached')),
            stop_reason     TEXT CHECK (stop_reason IN ('manual_stop','crashed','idle_ttl_expired')),
            started_at      INTEGER NOT NULL,
            last_active_at  INTEGER NOT NULL,
            stopped_at      INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_processes_status_active ON processes(status, last_active_at DESC);
        `);
        this.db.exec("PRAGMA user_version = 2;");
      } else if (version < 2) {
        const pCols = this.db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
        const existingP = new Set(pCols.map((c) => c.name));
        if (!existingP.has("args_json")) {
          this.db.exec("ALTER TABLE processes ADD COLUMN args_json TEXT;");
        }
        if (!existingP.has("idle_ttl_ms")) {
          this.db.exec("ALTER TABLE processes ADD COLUMN idle_ttl_ms INTEGER;");
        }
        this.db.exec("PRAGMA user_version = 2;");
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  private migrateColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("worktree_path")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN worktree_path TEXT;");
    }
    if (!existing.has("worktree_branch")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN worktree_branch TEXT;");
    }
  }

  getLogPath(taskId: string): string {
    return path.join(this.logsDir, `${taskId}.jsonl`);
  }

  insert(record: TaskRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO tasks (
        task_id, provider_id, transport, workdir, prompt, status,
        pid, pgid, process_cmd, external_id, session_id, checkpoint_id,
        worktree_path, worktree_branch, exit_code, log_path, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.task_id,
      record.provider_id,
      record.transport,
      record.workdir,
      record.prompt,
      record.status,
      record.pid,
      record.pgid,
      record.process_cmd,
      record.external_id,
      record.session_id,
      record.checkpoint_id,
      record.worktree_path ?? null,
      record.worktree_branch ?? null,
      record.exit_code,
      record.log_path,
      record.started_at,
      record.finished_at
    );
  }

  update(
    taskId: string,
    patch: Partial<
      Pick<
        TaskRecord,
        | "status"
        | "pid"
        | "pgid"
        | "process_cmd"
        | "external_id"
        | "session_id"
        | "checkpoint_id"
        | "worktree_path"
        | "worktree_branch"
        | "exit_code"
        | "finished_at"
      >
    >
  ): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const setClause = entries.map(([k]) => `${k} = ?`).join(", ");
    const values = entries.map(([, v]) => v as string | number | null);
    const stmt = this.db.prepare(`UPDATE tasks SET ${setClause} WHERE task_id = ?`);
    stmt.run(...values, taskId);
  }

  get(taskId: string): TaskRecord | null {
    const stmt = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?");
    const row = stmt.get(taskId) as unknown as TaskRecord | undefined;
    return row ?? null;
  }

  list(limit = 50): TaskRecord[] {
    const stmt = this.db.prepare("SELECT * FROM tasks ORDER BY started_at DESC LIMIT ?");
    return stmt.all(limit) as unknown as TaskRecord[];
  }

  countRunning(): number {
    const stmt = this.db.prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status = 'running'");
    const row = stmt.get() as { cnt: number };
    return Number(row.cnt ?? 0);
  }

  async reconcileRunningOnStartup(): Promise<number> {
    const stmt = this.db.prepare("SELECT * FROM tasks WHERE status = 'running'");
    const running = stmt.all() as unknown as TaskRecord[];
    let orphanedCount = 0;

    for (const task of running) {
      if (task.pid === null || task.transport === "http") {
        this.update(task.task_id, { status: "orphaned", finished_at: Date.now() });
        orphanedCount++;
        continue;
      }

      const alive = await isPidStillMatching(task.pid, task.process_cmd);
      if (!alive) {
        this.update(task.task_id, { status: "orphaned", finished_at: Date.now() });
        orphanedCount++;
      }
    }

    return orphanedCount;
  }

  async purgeExpired(ttlHours: number): Promise<number> {
    const cutoff = Date.now() - ttlHours * 3600 * 1000;
    const selectStmt = this.db.prepare(
      "SELECT task_id, log_path FROM tasks WHERE status != 'running' AND started_at < ?"
    );
    const expired = selectStmt.all(cutoff) as unknown as Array<{ task_id: string; log_path: string }>;
    if (expired.length === 0) return 0;

    const deleteStmt = this.db.prepare("DELETE FROM tasks WHERE task_id = ?");
    for (const row of expired) {
      deleteStmt.run(row.task_id);
      if (row.log_path) {
        await fsp.rm(row.log_path, { force: true }).catch(() => {});
      }
    }
    return expired.length;
  }

  getShellCwd(sessionId: string): string | null {
    const stmt = this.db.prepare("SELECT cwd FROM shell_sessions WHERE session_id = ?");
    const row = stmt.get(sessionId) as { cwd: string } | undefined;
    return row?.cwd ?? null;
  }

  setShellCwd(sessionId: string, cwd: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO shell_sessions (session_id, cwd, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at
    `);
    stmt.run(sessionId, cwd, Date.now());
  }

  reserveProcessForStart(
    record: Omit<ProcessRecord, "log_generation">,
    maxConcurrent: number,
    rotateLogGeneration: boolean
  ): { reserved: boolean; reason?: "already_running" | "limit_reached" | "case_collision"; record?: ProcessRecord } {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const caseMatch = this.db
        .prepare("SELECT * FROM processes WHERE LOWER(id) = LOWER(?)")
        .get(record.id) as unknown as ProcessRecord | undefined;

      if (caseMatch && caseMatch.id !== record.id) {
        this.db.exec("COMMIT;");
        return { reserved: false, reason: "case_collision", record: caseMatch };
      }

      const existing = caseMatch;
      if (existing && (existing.status === "running" || existing.status === "orphaned_reattached")) {
        this.db.exec("COMMIT;");
        return { reserved: false, reason: "already_running", record: existing };
      }

      const cntRow = this.db
        .prepare("SELECT COUNT(*) as cnt FROM processes WHERE status IN ('running','orphaned_reattached')")
        .get() as { cnt: number };
      if (Number(cntRow.cnt ?? 0) >= maxConcurrent) {
        this.db.exec("COMMIT;");
        return { reserved: false, reason: "limit_reached" };
      }

      const nextGen = existing
        ? rotateLogGeneration
          ? existing.log_generation + 1
          : existing.log_generation
        : 1;

      const full: ProcessRecord = { ...record, log_generation: nextGen };
      this.db
        .prepare(`
          INSERT INTO processes (
            id, pid, pgid, start_time, cwd, command, args_json, cmd_fingerprint,
            health_check, idle_ttl_ms, log_path, log_generation, status, stop_reason,
            started_at, last_active_at, stopped_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            pid = excluded.pid,
            pgid = excluded.pgid,
            start_time = excluded.start_time,
            cwd = excluded.cwd,
            command = excluded.command,
            args_json = excluded.args_json,
            cmd_fingerprint = excluded.cmd_fingerprint,
            health_check = excluded.health_check,
            idle_ttl_ms = excluded.idle_ttl_ms,
            log_path = excluded.log_path,
            log_generation = excluded.log_generation,
            status = excluded.status,
            stop_reason = excluded.stop_reason,
            started_at = excluded.started_at,
            last_active_at = excluded.last_active_at,
            stopped_at = excluded.stopped_at
        `)
        .run(
          full.id,
          full.pid,
          full.pgid,
          full.start_time,
          full.cwd,
          full.command,
          full.args_json,
          full.cmd_fingerprint,
          full.health_check,
          full.idle_ttl_ms,
          full.log_path,
          full.log_generation,
          full.status,
          full.stop_reason,
          full.started_at,
          full.last_active_at,
          full.stopped_at
        );

      this.db.exec("COMMIT;");
      return { reserved: true, record: full };
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  getProcess(id: string): ProcessRecord | null {
    const row = this.db
      .prepare("SELECT * FROM processes WHERE id = ?")
      .get(id) as unknown as ProcessRecord | undefined;
    return row ?? null;
  }

  listProcesses(limit = 50): ProcessRecord[] {
    return this.db
      .prepare("SELECT * FROM processes ORDER BY last_active_at DESC LIMIT ?")
      .all(limit) as unknown as ProcessRecord[];
  }

  countActiveProcesses(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM processes WHERE status IN ('running','orphaned_reattached')")
      .get() as { cnt: number };
    return Number(row.cnt ?? 0);
  }

  updateProcess(
    id: string,
    patch: Partial<
      Pick<
        ProcessRecord,
        | "pid"
        | "pgid"
        | "start_time"
        | "health_check"
        | "log_generation"
        | "status"
        | "stop_reason"
        | "last_active_at"
        | "stopped_at"
      >
    >
  ): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const setClause = entries.map(([k]) => `${k} = ?`).join(", ");
    const values = entries.map(([, v]) => v as string | number | null);
    this.db.prepare(`UPDATE processes SET ${setClause} WHERE id = ?`).run(...values, id);
  }

  async purgeExpiredProcesses(tombstoneTtlHours = 24): Promise<number> {
    const cutoff = Date.now() - tombstoneTtlHours * 3600 * 1000;
    const rows = this.db
      .prepare("SELECT id, log_path FROM processes WHERE status = 'stopped' AND COALESCE(stopped_at, last_active_at) < ?")
      .all(cutoff) as unknown as Array<{ id: string; log_path: string }>;
    if (rows.length === 0) return 0;

    const del = this.db.prepare("DELETE FROM processes WHERE id = ?");
    for (const row of rows) {
      del.run(row.id);
      if (row.log_path) {
        await fsp.rm(row.log_path, { force: true }).catch(() => {});
        await fsp.rm(`${row.log_path}.1`, { force: true }).catch(() => {});
      }
    }
    return rows.length;
  }

  close(): void {
    this.db.close();
  }
}
