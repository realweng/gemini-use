import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderManifest } from "../../src/config/schema.js";
import { CliAdapter, renderCliArgs } from "../../src/providers/adapters/cli.js";
import { HttpAdapter } from "../../src/providers/adapters/http.js";
import { createOutputParser } from "../../src/providers/parsers/ndjson.js";
import type { NormalizedAgentEvent } from "../../src/providers/types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CliAdapter & HttpAdapter", () => {
  it("renders CLI args with resumeArgs and inserts extraArgs before --", () => {
    const manifest: ProviderManifest = {
      id: "demo",
      transport: "cli",
      command: "demo",
      args: ["--", "{{prompt}}"],
      resumeArgs: ["--resume", "{{sessionId}}", "--", "{{prompt}}"],
      promptVia: "arg",
      parser: "plain-text",
    };

    const args = renderCliArgs(manifest, {
      taskId: "t1",
      providerId: "demo",
      prompt: "-starts-with-dash",
      workdir: "/tmp",
      sessionId: "sess-42",
      extraArgs: ["--verbose"],
    });

    expect(args).toEqual(["--resume", "sess-42", "--verbose", "--", "-starts-with-dash"]);
  });

  it("runs a real CLI process via stdin and parses NDJSON session_id", async () => {
    const adapter = new CliAdapter();
    const manifest: ProviderManifest = {
      id: "node-fake",
      transport: "cli",
      command: process.execPath,
      args: [
        "-e",
        'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => { console.log(JSON.stringify({ session_id: "s-99", type: "result", result: "echo:" + d.trim() })); });',
      ],
      promptVia: "stdin",
      parser: "ndjson-claude",
    };

    const events: NormalizedAgentEvent[] = [];
    const handle = await adapter.start(
      manifest,
      { taskId: "t2", providerId: "node-fake", prompt: "hello-stdin", workdir: os.tmpdir() },
      (ev) => events.push(ev)
    );

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("s-99");
    expect(events.some((e) => e.type === "progress" && e.message === "echo:hello-stdin")).toBe(true);
  });

  it("dispatches tasks via HttpAdapter, extracts sessionId, and handles HTTP errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "http-job-7", sessionId: "http-sess-1", ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const adapter = new HttpAdapter();
    const manifest: ProviderManifest = {
      id: "mock-t3",
      transport: "http",
      baseUrl: "http://localhost:3773",
      dispatchPath: "/api/tasks",
      promptVia: "arg",
      parser: "plain-text",
      timeoutMs: 5_000,
    };

    const events: NormalizedAgentEvent[] = [];
    const handle = await adapter.start(
      manifest,
      { taskId: "t3", providerId: "mock-t3", prompt: "fix bug", workdir: os.tmpdir() },
      (ev) => events.push(ev)
    );

    const res = await handle.done;
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://localhost:3773/api/tasks",
      expect.objectContaining({ method: "POST" })
    );
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("http-sess-1");

    // Non-2xx error mapping
    fetchSpy.mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    const errEvents: NormalizedAgentEvent[] = [];
    const errHandle = await adapter.start(
      manifest,
      { taskId: "t4", providerId: "mock-t3", prompt: "fail me", workdir: os.tmpdir() },
      (ev) => errEvents.push(ev)
    );
    const errRes = await errHandle.done;
    expect(errRes.exitCode).toBe(1);
    expect(errEvents.some((e) => e.type === "failed" && e.code === "HTTP_ERROR")).toBe(true);
  });

  it("drops claude thinking_tokens heartbeats and deduplicates session_id started events", () => {
    const parser = createOutputParser("ndjson-claude");

    const ev1 = parser.parseLine(
      "stdout",
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-abc" })
    );
    const ev2 = parser.parseLine(
      "stdout",
      JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens: 42, session_id: "sess-abc" })
    );
    const ev3 = parser.parseLine(
      "stdout",
      JSON.stringify({ type: "result", result: "done", session_id: "sess-abc" })
    );

    expect(ev1.filter((e) => e.type === "started")).toHaveLength(1);
    expect(ev2).toEqual([]);
    expect(ev3.filter((e) => e.type === "started")).toHaveLength(0);
    expect(ev3).toEqual([
      expect.objectContaining({ type: "progress", phase: "result", message: "done" }),
    ]);
  });
});
