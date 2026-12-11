import crypto from "node:crypto";
import type { GlobalConfig, IsolationMode } from "../config/schema.js";
import { AppError } from "../errors.js";
import { createGitCheckpoint } from "../git/checkpoint.js";
import { getGitShortStatus } from "../git/diff.js";
import { createGitWorktree } from "../git/worktree.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { NormalizedAgentEvent, RunningHandle } from "../providers/types.js";
import { readJsonlLog, TaskLogStream } from "./log-stream.js";
import { sendTaskCompletionNotification, type TaskNotificationInput } from "./notify.js";
import { TaskStore, type TaskRecord } from "./task-store.js";

interface ActiveTaskState {
  handle: RunningHandle;
  logStream: TaskLogStream<NormalizedAgentEvent>;
  terminalReason: "cancelled" | "timed_out" | null;
  finalized: boolean;
  timeoutTimer?: NodeJS.Timeout;
  settled: Promise<void>;
  resolveSettled: () => void;
  eventListeners: Set<(ev: NormalizedAgentEvent) => void>;
  waiterCount: number;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export type WaitOutcome = "completed" | "wait_timed_out" | "wait_aborted" | "daemon_shutdown";

export interface RunAgentOptions {
  providerId: string;
  prompt: string;
  workdir: string;
  async?: boolean;
  sessionId?: string;
  extraArgs?: string[];
  isolation?: IsolationMode;
  timeoutMs?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
  onEvent?: (ev: NormalizedAgentEvent) => void;
}

export interface AgentStatusOptions {
  taskId?: string;
  offsetLine?: number;
  tailLines?: number;
  cancel?: boolean;
  waitMs?: number;
  signal?: AbortSignal;
  onEvent?: (ev: NormalizedAgentEvent) => void;
}

export interface TaskManagerDeps {
  notifyFn?: (input: TaskNotificationInput) => void;
}

export class TaskManager {
  private readonly store: TaskStore;
  private readonly active = new Map<string, ActiveTaskState>();
  private readonly shutdownWaiters = new Set<() => void>();
  private readonly notifyFn: (input: TaskNotificationInput) => void;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: GlobalConfig,
    private readonly registry: ProviderRegistry,
    deps: TaskManagerDeps = {}
  ) {
    this.store = new TaskStore(config.runtime.stateDir);
    this.notifyFn = deps.notifyFn ?? sendTaskCompletionNotification;
  }

  getStore(): TaskStore {
    return this.store;
  }

  getActiveCount(): number {
    return this.active.size;
  }

  async init(): Promise<{ orphanedReconciled: number; expiredPurged: number }> {
    const orphanedReconciled = await this.store.reconcileRunningOnStartup();
    const expiredPurged = await this.store.purgeExpired(this.config.runtime.taskTtlHours);

    this.purgeTimer = setInterval(() => {
      void this.store.purgeExpired(this.config.runtime.taskTtlHours).catch(() => {});
    }, 6 * 3600 * 1000);
    this.purgeTimer.unref();

    return { orphanedReconciled, expiredPurged };
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    const waitersSnapshot = [...this.shutdownWaiters];
    this.shutdownWaiters.clear();
    for (const notify of waitersSnapshot) {
      try {
        notify();
      } catch {
        // ignore waiter callback errors during shutdown
      }
    }

    this.shutdownPromise = (async () => {
      if (this.purgeTimer) {
        clearInterval(this.purgeTimer);
        this.purgeTimer = null;
      }
      const snapshot = [...this.active.entries()];
      await Promise.allSettled(
        snapshot.map(async ([taskId, state]) => {
          if (state.timeoutTimer) {
            clearTimeout(state.timeoutTimer);
            state.timeoutTimer = undefined;
          }
          if (state.terminalReason === null) {
            state.terminalReason = "cancelled";
          }
          await state.handle.cancel().catch(() => {});
          if (!state.finalized) {
            state.finalized = true;
            this.store.update(taskId, { status: state.terminalReason, finished_at: Date.now() });
          }
          await state.logStream.close().catch(() => {});
          state.resolveSettled();
        })
      );
      this.active.clear();
      this.store.close();
    })();

    return this.shutdownPromise;
  }

  async run(options: RunAgentOptions): Promise<string> {
    const isolation = options.isolation ?? "checkpoint";

    const runningCount = this.active.size;
    if (runningCount >= this.config.runtime.maxConcurrentTasks) {
      throw new AppError(
        "CONCURRENCY_LIMIT",
        `Max concurrent tasks (${this.config.runtime.maxConcurrentTasks}) reached. Wait for or cancel an active task.`,
        { active_tasks: Array.from(this.active.keys()) }
      );
    }

    const manifest = this.registry.getManifest(options.providerId);
    const adapter = this.registry.getAdapter(manifest.transport);

    const taskId = `${manifest.id}-${crypto.randomBytes(4).toString("hex")}`;
    let effectiveWorkdir = options.workdir;
    let checkpointId: string | null = null;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    let isolationNote = "";

    if (isolation === "worktree") {
      const wt = await createGitWorktree(options.workdir, taskId, this.config.runtime.stateDir);
      effectiveWorkdir = wt.worktree_path;
      worktreePath = wt.worktree_path;
      worktreeBranch = wt.branch;
    } else if (isolation === "checkpoint") {
      try {
        const cp = await createGitCheckpoint(options.workdir, `agent:${manifest.id}`);
        checkpointId = cp.checkpoint_id;
      } catch (err) {
        if (err instanceof AppError && (err.code === "NOT_GIT_REPO" || err.code === "UNBORN_HEAD")) {
          isolationNote = ` (checkpoint skipped: ${err.code})`;
        } else {
          throw err;
        }
      }
    }

    const logPath = this.store.getLogPath(taskId);
    const maxChars = options.maxOutputChars ?? this.config.runtime.maxOutputChars;
    const logStream = new TaskLogStream<NormalizedAgentEvent>(
      logPath,
      maxChars,
      this.config.runtime.headRatio
    );

    const startedAt = Date.now();
    const record: TaskRecord = {
      task_id: taskId,
      provider_id: manifest.id,
      transport: manifest.transport,
      workdir: options.workdir,
      prompt: options.prompt,
      status: "running",
      pid: null,
      pgid: null,
      process_cmd: manifest.command ?? null,
      external_id: null,
      session_id: options.sessionId ?? null,
      checkpoint_id: checkpointId,
      worktree_path: worktreePath,
      worktree_branch: worktreeBranch,
      exit_code: null,
      log_path: logPath,
      started_at: startedAt,
      finished_at: null,
    };
    this.store.insert(record);

    const runAsync = options.async ?? true;
    const eventListeners = new Set<(ev: NormalizedAgentEvent) => void>();
    if (!runAsync && options.onEvent) {
      eventListeners.add(options.onEvent);
    }

    const emit = (ev: NormalizedAgentEvent) => {
      logStream.writeEvent(ev);
      if (ev.type === "output") {
        logStream.appendText(`${ev.stream === "stderr" ? "[stderr] " : ""}${ev.text}\n`);
      } else if (ev.type === "progress") {
        logStream.appendText(`[${ev.phase}] ${ev.message}\n`);
      } else if (ev.type === "failed") {
        logStream.appendText(`[failed:${ev.code}] ${ev.message}\n`);
      } else if (ev.type === "started" && ev.sessionId && !this.shuttingDown) {
        this.store.update(taskId, { session_id: ev.sessionId });
      }
      for (const listener of eventListeners) {
        try {
          listener(ev);
        } catch {
          // Never allow a waiter listener to disrupt task execution
        }
      }
    };

    let handle: RunningHandle;
    try {
      handle = await adapter.start(
        manifest,
        {
          taskId,
          providerId: manifest.id,
          prompt: options.prompt,
          workdir: effectiveWorkdir,
          sessionId: options.sessionId,
          extraArgs: options.extraArgs,
          isolation,
          timeoutMs: options.timeoutMs,
        },
        emit
      );
    } catch (err) {
      eventListeners.clear();
      this.store.update(taskId, { status: "failed", finished_at: Date.now() });
      await logStream.close();
      throw err;
    }

    this.store.update(taskId, {
      pid: handle.pid ?? null,
      pgid: handle.pgid ?? null,
      process_cmd: handle.processCmd ?? manifest.command ?? null,
      external_id: handle.externalId ?? null,
    });

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const activeState: ActiveTaskState = {
      handle,
      logStream,
      terminalReason: null,
      finalized: false,
      settled,
      resolveSettled,
      eventListeners,
      waiterCount: runAsync ? 0 : 1,
    };
    this.active.set(taskId, activeState);

    const rawHardTimeout = options.timeoutMs ?? manifest.timeoutMs;
    if (
      runAsync &&
      typeof rawHardTimeout === "number" &&
      Number.isFinite(rawHardTimeout) &&
      rawHardTimeout > 0
    ) {
      const hardTimeoutMs = Math.max(1, Math.min(Math.floor(rawHardTimeout), MAX_TIMEOUT_MS));
      activeState.timeoutTimer = setTimeout(() => {
        if (activeState.terminalReason !== null || activeState.finalized || !this.active.has(taskId)) {
          return;
        }
        activeState.terminalReason = "timed_out";
        emit({
          type: "failed",
          ts: Date.now(),
          code: "TIMEOUT",
          message: `Task ${taskId} timed out after ${hardTimeoutMs}ms.`,
        });
        void activeState.handle.cancel().catch(() => {});
      }, hardTimeoutMs);
      activeState.timeoutTimer.unref();
    }

    let finalNotification: { status: string; summary?: string } | null = null;

    void handle.done
      .then(async (res) => {
        if (activeState.finalized) return;
        activeState.finalized = true;

        const finalStatus =
          activeState.terminalReason === "cancelled"
            ? "cancelled"
            : activeState.terminalReason === "timed_out"
              ? "timed_out"
              : res.exitCode === 0
                ? "completed"
                : "failed";

        if (activeState.terminalReason !== "timed_out") {
          emit({
            type: "completed",
            ts: Date.now(),
            exitCode: res.exitCode ?? -1,
            summary: res.summary,
          });
        }

        if (!this.shuttingDown) {
          this.store.update(taskId, {
            status: finalStatus,
            exit_code: res.exitCode ?? null,
            session_id: res.sessionId ?? undefined,
            finished_at: Date.now(),
          });
        }

        if (finalStatus === "completed" || finalStatus === "failed" || finalStatus === "timed_out") {
          finalNotification = { status: finalStatus, summary: res.summary };
        }
      })
      .catch((err) => {
        if (activeState.finalized) return;
        activeState.finalized = true;
        const message = err instanceof Error ? err.message : String(err);
        emit({
          type: "failed",
          ts: Date.now(),
          code: "INTERNAL_ERROR",
          message,
        });
        const finalStatus = activeState.terminalReason ?? "failed";
        if (!this.shuttingDown) {
          this.store.update(taskId, {
            status: finalStatus,
            exit_code: -1,
            finished_at: Date.now(),
          });
        }
        if (finalStatus === "failed" || finalStatus === "timed_out") {
          finalNotification = { status: finalStatus, summary: message };
        }
      })
      .finally(async () => {
        if (activeState.timeoutTimer) {
          clearTimeout(activeState.timeoutTimer);
          activeState.timeoutTimer = undefined;
        }
        const hadActiveWaiter = activeState.waiterCount > 0;
        this.active.delete(taskId);
        await logStream.close().catch(() => {});
        activeState.eventListeners.clear();
        // Resolve waiters strictly AFTER active.delete() and logStream.close() flush
        resolveSettled();

        if (
          finalNotification &&
          this.config.runtime.notifyOnComplete &&
          !this.shuttingDown &&
          !hadActiveWaiter
        ) {
          this.notifyFn({
            providerId: manifest.id,
            taskId,
            status: finalNotification.status,
            elapsedMs: Date.now() - startedAt,
            summary: finalNotification.summary,
          });
        }
      });

    if (runAsync) {
      const lines = [
        `Started async agent task.`,
        `task_id: ${taskId}`,
        `provider: ${manifest.id} (${manifest.transport})`,
        `workdir: ${options.workdir}`,
        `isolation: ${isolation}${isolationNote}`,
      ];
      if (checkpointId) lines.push(`checkpoint_id: ${checkpointId}`);
      if (worktreePath) {
        lines.push(`worktree_path: ${worktreePath}`);
        lines.push(`worktree_branch: ${worktreeBranch}`);
      }
      lines.push(`log_path: ${logPath}`);
      lines.push(
        `Use agent_status(task_id="${taskId}", wait_ms=45000) to wait for completion with live progress, or agent_status(task_id="${taskId}") to inspect logs/cancel.`
      );
      return lines.join("\n");
    }

    const syncTimeoutMs = Math.max(
      5_000,
      Math.min(options.timeoutMs ?? manifest.timeoutMs ?? 120_000, 600_000)
    );

    const syncOutcome = await this.waitForActiveTask(activeState, syncTimeoutMs, {
      signal: options.signal,
      onEvent: options.onEvent,
      alreadyRegistered: true,
    });

    if (syncOutcome === "daemon_shutdown" || this.shuttingDown) {
      return `Task ${taskId} interrupted by daemon shutdown.`;
    }

    if (syncOutcome === "wait_timed_out" || syncOutcome === "wait_aborted") {
      return [
        syncOutcome === "wait_aborted"
          ? `Wait aborted for task ${taskId}; task continues in background.`
          : `Task ${taskId} is still running after ${syncTimeoutMs}ms and continues in background.`,
        ...(checkpointId ? [`checkpoint_id: ${checkpointId}`] : []),
        ...(worktreeBranch ? [`worktree_branch: ${worktreeBranch}`] : []),
        `Use agent_status(task_id="${taskId}", wait_ms=45000) to continue waiting or cancel it.`,
      ].join("\n");
    }

    return this.status({ taskId, tailLines: 120 });
  }

  private async waitForActiveTask(
    activeState: ActiveTaskState,
    timeoutMs: number,
    opts: {
      signal?: AbortSignal;
      onEvent?: (ev: NormalizedAgentEvent) => void;
      alreadyRegistered: boolean;
    }
  ): Promise<WaitOutcome> {
    if (!opts.alreadyRegistered) {
      if (opts.onEvent) {
        activeState.eventListeners.add(opts.onEvent);
      }
      activeState.waiterCount += 1;
    }

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let onShutdown: (() => void) | undefined;

    try {
      return await new Promise<WaitOutcome>((resolve) => {
        if (opts.signal?.aborted) {
          resolve("wait_aborted");
          return;
        }
        let done = false;
        const finish = (res: WaitOutcome) => {
          if (done) return;
          done = true;
          resolve(res);
        };

        void activeState.settled.then(() => finish("completed"));

        timer = setTimeout(() => finish("wait_timed_out"), timeoutMs);
        timer.unref();

        onShutdown = () => finish("daemon_shutdown");
        this.shutdownWaiters.add(onShutdown);

        if (opts.signal) {
          onAbort = () => finish("wait_aborted");
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onShutdown) this.shutdownWaiters.delete(onShutdown);
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
      if (opts.onEvent) {
        activeState.eventListeners.delete(opts.onEvent);
      }
      activeState.waiterCount = Math.max(0, activeState.waiterCount - 1);
    }
  }

  async status(options: AgentStatusOptions): Promise<string> {
    const waitMs = options.waitMs;
    if (waitMs !== undefined && waitMs > 0) {
      if (!options.taskId) {
        throw new AppError("INVALID_INPUT", "wait_ms requires task_id.");
      }
      if (options.cancel) {
        throw new AppError("INVALID_INPUT", "wait_ms cannot be combined with cancel=true.");
      }
      return this.waitAndRenderStatus(options as AgentStatusOptions & { taskId: string; waitMs: number });
    }

    return this.renderStatusSnapshot(options);
  }

  private async waitAndRenderStatus(
    options: AgentStatusOptions & { taskId: string; waitMs: number }
  ): Promise<string> {
    if (this.shuttingDown) {
      return [
        `wait_outcome: daemon_shutdown`,
        `wait_timed_out: false`,
        `elapsed_ms: 0`,
        `task_id: ${options.taskId}`,
      ].join("\n");
    }

    const record = this.store.get(options.taskId);
    if (!record) {
      throw new AppError("NOT_FOUND", `Unknown task_id: "${options.taskId}".`);
    }

    // Subscribe-then-check synchronously: treat finalized/non-running tasks as already terminal
    const activeState = this.active.get(options.taskId);
    if (!activeState || activeState.finalized || record.status !== "running") {
      const snapshot = await this.renderStatusSnapshot(options);
      return [
        `wait_outcome: completed`,
        `wait_timed_out: false`,
        `elapsed_ms: 0`,
        snapshot,
      ].join("\n");
    }

    if (options.signal?.aborted) {
      return [
        `wait_outcome: wait_aborted`,
        `wait_timed_out: false`,
        `elapsed_ms: 0`,
        `task_id: ${options.taskId}`,
        `status: running`,
      ].join("\n");
    }

    const waitStartedAt = Date.now();
    const boundedWaitMs = Math.max(1, Math.min(Math.floor(options.waitMs), MAX_TIMEOUT_MS));

    const outcome = await this.waitForActiveTask(activeState, boundedWaitMs, {
      signal: options.signal,
      onEvent: options.onEvent,
      alreadyRegistered: false,
    });

    const elapsedMs = Math.max(0, Date.now() - waitStartedAt);

    if (outcome === "daemon_shutdown" || this.shuttingDown) {
      return [
        `wait_outcome: daemon_shutdown`,
        `wait_timed_out: false`,
        `elapsed_ms: ${elapsedMs}`,
        `task_id: ${options.taskId}`,
      ].join("\n");
    }

    if (outcome === "wait_aborted") {
      return [
        `wait_outcome: wait_aborted`,
        `wait_timed_out: false`,
        `elapsed_ms: ${elapsedMs}`,
        `task_id: ${options.taskId}`,
        `status: running`,
      ].join("\n");
    }

    const forceLogRead = outcome === "wait_timed_out";
    const snapshot = await this.renderStatusSnapshot(options, forceLogRead);
    return [
      `wait_outcome: ${outcome}`,
      `wait_timed_out: ${outcome === "wait_timed_out" ? "true" : "false"}`,
      `elapsed_ms: ${elapsedMs}`,
      snapshot,
    ].join("\n");
  }

  private async renderStatusSnapshot(
    options: AgentStatusOptions,
    forceLogRead = false
  ): Promise<string> {
    if (!options.taskId) {
      const rows = this.store.list(50);
      if (rows.length === 0) return "No agent tasks recorded.";
      const lines = rows.map(
        (r) =>
          `${r.task_id} | ${r.provider_id} (${r.transport}) | ${r.status} | cp=${r.checkpoint_id ?? "-"} | wt=${r.worktree_branch ?? "-"} | ${r.workdir}`
      );
      return `Agent tasks (${lines.length}):\n${lines.join("\n")}`;
    }

    const record = this.store.get(options.taskId);
    if (!record) {
      throw new AppError("NOT_FOUND", `Unknown task_id: "${options.taskId}".`);
    }

    const activeState = this.active.get(options.taskId);
    if (options.cancel && activeState && record.status === "running") {
      if (activeState.timeoutTimer) {
        clearTimeout(activeState.timeoutTimer);
        activeState.timeoutTimer = undefined;
      }
      if (activeState.terminalReason === null) {
        activeState.terminalReason = "cancelled";
      }
      await activeState.handle.cancel().catch(() => {});
      if (!activeState.finalized) {
        activeState.finalized = true;
        if (!this.shuttingDown) {
          this.store.update(options.taskId, {
            status: activeState.terminalReason,
            finished_at: Date.now(),
          });
        }
      }
      // Wake any blocked waiters immediately even if subprocess teardown lags
      activeState.resolveSettled();
    }

    const latest = this.shuttingDown ? record : (this.store.get(options.taskId) ?? record);
    const parts = [
      `task_id: ${latest.task_id}`,
      `provider: ${latest.provider_id} (${latest.transport})`,
      `status: ${latest.status}`,
      `workdir: ${latest.workdir}`,
      `checkpoint_id: ${latest.checkpoint_id ?? "none"}`,
      ...(latest.worktree_path ? [`worktree_path: ${latest.worktree_path}`] : []),
      ...(latest.worktree_branch ? [`worktree_branch: ${latest.worktree_branch}`] : []),
      `session_id: ${latest.session_id ?? "none"}`,
      `started_at: ${new Date(latest.started_at).toISOString()}`,
    ];
    if (latest.finished_at) parts.push(`finished_at: ${new Date(latest.finished_at).toISOString()}`);
    if (latest.exit_code !== null) parts.push(`exit_code: ${latest.exit_code}`);
    parts.push(`log_path: ${latest.log_path}`);

    if (latest.status !== "running") {
      const inspectDir = latest.worktree_path ?? latest.workdir;
      const gitStatus = await getGitShortStatus(inspectDir);
      if (gitStatus) {
        parts.push(`--- git status (${inspectDir}) ---\n${gitStatus}`);
      }
    }

    if (forceLogRead || options.offsetLine !== undefined || !activeState || activeState.finalized || latest.status !== "running") {
      const logRead = await readJsonlLog(latest.log_path, {
        offsetLine: options.offsetLine,
        tailLines: options.tailLines ?? 80,
      });
      parts.push(
        `--- events (showing ${logRead.lines.length} of ${logRead.totalLines}, next_offset_line: ${logRead.nextOffsetLine}) ---`
      );
      if (logRead.lines.length > 0) {
        parts.push(logRead.lines.join("\n"));
      } else {
        parts.push("(no events)");
      }
    } else {
      parts.push(
        `--- live output preview ---\n${activeState.logStream.renderMemoryPreview() || "(no output yet)"}`
      );
    }

    return parts.join("\n");
  }
}
