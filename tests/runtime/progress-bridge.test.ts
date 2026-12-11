import { afterEach, describe, expect, it, vi } from "vitest";
import { ProgressBridge, type ProgressNotificationPayload } from "../../src/runtime/progress-bridge.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("ProgressBridge", () => {
  it("throttles noisy output events while immediately sending high-priority lifecycle events", () => {
    const sent: ProgressNotificationPayload[] = [];
    const bridge = new ProgressBridge({
      progressToken: "tok-1",
      minIntervalMs: 500,
      sendNotification: async (n) => {
        sent.push(n);
      },
    });

    bridge.handleEvent({ type: "started", ts: Date.now(), pid: 1234 });
    bridge.handleEvent({ type: "output", ts: Date.now(), stream: "stdout", text: "line 1" });
    bridge.handleEvent({ type: "output", ts: Date.now(), stream: "stdout", text: "line 2" });
    bridge.handleEvent({ type: "progress", ts: Date.now(), phase: "test", message: "running vitest" });
    bridge.handleEvent({ type: "completed", ts: Date.now(), exitCode: 0 });

    // started + progress + completed always pass; noisy outputs right after started are throttled
    expect(sent.map((s) => s.params.message)).toEqual([
      "Agent started (pid: 1234)",
      "[test] running vitest",
      "Agent completed (exit_code: 0)",
    ]);
    expect(sent.every((s) => s.params.progressToken === "tok-1")).toBe(true);
    expect(sent.map((s) => s.params.progress)).toEqual([1, 2, 3]);
    bridge.stop();
  });

  it("swallows transport send errors without throwing", () => {
    const bridge = new ProgressBridge({
      progressToken: 42,
      minIntervalMs: 0,
      sendNotification: async () => {
        throw new Error("transport closed");
      },
    });

    expect(() => {
      bridge.handleEvent({ type: "failed", ts: Date.now(), code: "ERR", message: "boom" });
    }).not.toThrow();
    bridge.stop();
  });

  it("emits monotonic heartbeats on idle intervals, suppresses after recent real events, and stops cleanly", () => {
    vi.useFakeTimers();
    const sent: ProgressNotificationPayload[] = [];
    const bridge = new ProgressBridge({
      progressToken: "tok-hb",
      minIntervalMs: 0,
      sendNotification: async (n) => {
        sent.push(n);
      },
    });

    bridge.startHeartbeat(15_000, (elapsedMs) => `hb:${Math.round(elapsedMs / 1000)}s`);

    // First idle 15s -> heartbeat #1
    vi.advanceTimersByTime(15_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params.progress).toBe(1);
    expect(sent[0]!.params.message).toBe("hb:15s");

    // Real event at t=25s -> progress #2; next tick at t=30s should be suppressed (<15s since lastEmitAt)
    vi.advanceTimersByTime(10_000);
    bridge.handleEvent({ type: "tool_call", ts: Date.now(), name: "fs_read", status: "started" });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.params.progress).toBe(2);

    vi.advanceTimersByTime(5_000);
    expect(sent).toHaveLength(2);

    // Next tick at t=45s (20s since lastEmitAt) -> heartbeat #3
    vi.advanceTimersByTime(15_000);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.params.progress).toBe(3);

    // stop() clears timer and makes subsequent handleEvent() calls no-ops
    bridge.stop();
    bridge.stop(); // idempotent
    vi.advanceTimersByTime(60_000);
    bridge.handleEvent({ type: "completed", ts: Date.now(), exitCode: 0 });
    expect(sent).toHaveLength(3);
  });
});
