import { describe, expect, it } from "vitest";
import { ProgressBridge, type ProgressNotificationPayload } from "../../src/runtime/progress-bridge.js";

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
  });
});
