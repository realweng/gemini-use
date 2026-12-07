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
  private readonly minIntervalMs: number;

  constructor(private readonly options: ProgressBridgeOptions) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 300);
  }

  handleEvent(event: NormalizedAgentEvent): void {
    const now = Date.now();
    const isHighPriority = event.type !== "output";

    if (!isHighPriority && now - this.lastEmitAt < this.minIntervalMs) {
      return;
    }

    const message = formatEventMessage(event);
    if (!message) return;

    this.lastEmitAt = now;
    this.progress += 1;

    const payload: ProgressNotificationPayload = {
      method: "notifications/progress",
      params: {
        progressToken: this.options.progressToken,
        progress: this.progress,
        ...(event.type === "progress" && event.percent !== undefined ? { total: 100 } : {}),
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
