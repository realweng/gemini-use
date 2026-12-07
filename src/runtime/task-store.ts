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
    this.db.exec(SCHEMA_SQL);
    this.migrateColumns();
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

  close(): void {
    this.db.close();
  }
}
