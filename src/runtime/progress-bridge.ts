import type { NormalizedAgentEvent } from "../providers/types.js";

export type ProgressToken = string | number;

export interface ProgressNotificationPayload {
  method: "notifications/progress";
  params: {
    progressToken: ProgressToken;
    progress: number;
    total?: number;
    message?: string;
  };
}

export type SendProgressFn = (notification: ProgressNotificationPayload) => Promise<void>;

export interface ProgressBridgeOptions {
  progressToken: ProgressToken;
  sendNotification: SendProgressFn;
  minIntervalMs?: number;
}

export class ProgressBridge {
  private progress = 0;
  private lastEmitAt = 0;
  private stopped = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly startedAt = Date.now();
  private readonly minIntervalMs: number;

  constructor(private readonly options: ProgressBridgeOptions) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 300);
  }

  handleEvent(event: NormalizedAgentEvent): void {
    if (this.stopped) return;

    const now = Date.now();
    const isHighPriority = event.type !== "output";

    if (!isHighPriority && now - this.lastEmitAt < this.minIntervalMs) {
      return;
    }

    const message = formatEventMessage(event);
    if (!message) return;

    this.emitProgress(
      message,
      event.type === "progress" && event.percent !== undefined ? 100 : undefined
    );
  }

  startHeartbeat(
    intervalMs = 15_000,
    getMessage?: (elapsedMs: number) => string
  ): void {
    if (this.stopped || this.heartbeatTimer !== null) return;
    const safeInterval = Math.max(1_000, Math.floor(intervalMs));

    this.heartbeatTimer = setInterval(() => {
      if (this.stopped) return;
      const now = Date.now();
      if (this.lastEmitAt > 0 && now - this.lastEmitAt < safeInterval) {
        return;
      }
      const elapsedMs = Math.max(0, now - this.startedAt);
      const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
      const message = getMessage
        ? getMessage(elapsedMs)
        : `Agent task still running (${elapsedSec}s elapsed)...`;
      this.emitProgress(message);
    }, safeInterval);
    this.heartbeatTimer.unref();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private emitProgress(message: string, total?: number): void {
    if (this.stopped) return;
    this.lastEmitAt = Date.now();
    this.progress += 1;

    const payload: ProgressNotificationPayload = {
      method: "notifications/progress",
      params: {
        progressToken: this.options.progressToken,
        progress: this.progress,
        ...(total !== undefined ? { total } : {}),
        message: message.length > 240 ? `${message.slice(0, 237)}...` : message,
      },
    };

    // Never allow a client transport error to disrupt task execution
    void this.options.sendNotification(payload).catch(() => {});
  }
}

function formatEventMessage(event: NormalizedAgentEvent): string | null {
  switch (event.type) {
    case "started":
      return event.sessionId
        ? `Agent started (session: ${event.sessionId})`
        : `Agent started${event.pid ? ` (pid: ${event.pid})` : ""}`;
    case "progress":
      return `[${event.phase}] ${event.message}`;
    case "tool_call":
      return `Tool ${event.name} (${event.status})`;
    case "output": {
      const trimmed = event.text.trim();
      if (!trimmed) return null;
      return event.stream === "stderr" ? `[stderr] ${trimmed}` : trimmed;
    }
    case "completed":
      return `Agent completed (exit_code: ${event.exitCode})`;
    case "failed":
      return `Agent failed [${event.code}]: ${event.message}`;
    case "usage":
      return `Token usage: in=${event.inputTokens ?? 0}, out=${event.outputTokens ?? 0}`;
  }
}
