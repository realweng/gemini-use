import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalConfigSchema } from "../../src/config/schema.js";
import { ProviderRegistry } from "../../src/providers/registry.js";
import type {
  AgentAdapter,
  AgentRunRequest,
  NormalizedAgentEvent,
  ProviderManifest,
  RunningHandle,
} from "../../src/providers/types.js";
import { TaskManager } from "../../src/runtime/task-manager.js";
import { createMcpServerForRuntime, createRuntimeCore } from "../../src/server.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-wait-test-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

class ControlledAdapter implements AgentAdapter {
  readonly transport = "cli" as const;
  public controllers = new Map<
    string,
    {
      emit: (ev: NormalizedAgentEvent) => void;
      resolve: (res: { exitCode: number | null; summary?: string }) => void;
    }
  >();

  async checkHealth() {
    return { available: true, detail: "controlled ok" };
  }

  async start(
    _manifest: ProviderManifest,
    req: AgentRunRequest,
    onEvent: (ev: NormalizedAgentEvent) => void
  ): Promise<RunningHandle> {
    onEvent({ type: "started", ts: Date.now(), pid: 4242 });

    let resolveDone!: (res: { exitCode: number | null; summary?: string }) => void;
    const done = new Promise<{ exitCode: number | null; summary?: string }>((r) => {
      resolveDone = r;
    });

    this.controllers.set(req.taskId, {
      emit: onEvent,
      resolve: resolveDone,
    });

    return {
      pid: 4242,
      pgid: 4242,
      processCmd: "controlled-cli",
      done,
      cancel: async () => {
        resolveDone({ exitCode: -1, summary: "cancelled" });
      },
    };
  }
}

async function setupTaskManager() {
  const dir = makeTmpDir();
  const stateDir = path.join(dir, "state");
  const workdir = path.join(dir, "proj");
  fs.mkdirSync(workdir, { recursive: true });

  const config = GlobalConfigSchema.parse({
    runtime: { stateDir, maxConcurrentTasks: 4 },
    security: { allowedRoots: [dir] },
    providers: {
      fake: { id: "fake", transport: "cli", command: "controlled-cli" },
    },
  });

  const registry = new ProviderRegistry(config.providers);
  const adapter = new ControlledAdapter();
  registry.registerAdapter(adapter);

  const tm = new TaskManager(config, registry);
  cleanups.push(() => tm.shutdown());
  await tm.init();

  return { dir, workdir, tm, adapter };
}

describe("TaskManager agent_status wait_ms long-polling", () => {
  it("validates wait_ms cross-field constraints upfront", async () => {
    const { tm } = await setupTaskManager();

    await expect(tm.status({ waitMs: 1000 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    await expect(
      tm.status({ taskId: "fake-1234", cancel: true, waitMs: 1000 })
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    await expect(
      tm.status({ taskId: "does-not-exist", waitMs: 1000 })
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("streams live events during wait and wakes only after final JSONL log flush", async () => {
    const { workdir, tm, adapter } = await setupTaskManager();

    const runOut = await tm.run({
      providerId: "fake",
      prompt: "build project",
      workdir,
      async: true,
      isolation: "none",
    });
    const taskId = runOut.match(/task_id:\s*(\S+)/)![1]!;
    expect(runOut).toContain(`wait_ms=45000`);

    const ctrl = adapter.controllers.get(taskId)!;
    const seenEvents: NormalizedAgentEvent[] = [];

    const waitPromise = tm.status({
      taskId,
      waitMs: 5_000,
      onEvent: (ev) => seenEvents.push(ev),
    });

    setTimeout(() => {
      ctrl.emit({ type: "progress", ts: Date.now(), phase: "compile", message: "building ts" });
      ctrl.resolve({ exitCode: 0, summary: "all green" });
    }, 30);

    const out = await waitPromise;
    expect(out).toContain("wait_outcome: completed");
    expect(out).toContain("wait_timed_out: false");
    expect(out).toContain("status: completed");
    expect(out).toContain("exit_code: 0");
    // Final flushed completed event must be present in JSONL log
    expect(out).toContain('"type":"completed"');
    expect(out).toContain("all green");
    expect(seenEvents.some((e) => e.type === "progress")).toBe(true);
    expect(seenEvents.some((e) => e.type === "completed")).toBe(true);

    // Waiting on an already-finished task returns immediately with elapsed_ms: 0
    const alreadyDoneOut = await tm.status({ taskId, waitMs: 5_000 });
    expect(alreadyDoneOut).toContain("wait_outcome: completed");
    expect(alreadyDoneOut).toContain("elapsed_ms: 0");
    expect(alreadyDoneOut).toContain("status: completed");
  });

  it("returns wait_timed_out with next_offset_line when task is still running", async () => {
    const { workdir, tm, adapter } = await setupTaskManager();

    const runOut = await tm.run({
      providerId: "fake",
      prompt: "slow job",
      workdir,
      async: true,
      isolation: "none",
    });
    const taskId = runOut.match(/task_id:\s*(\S+)/)![1]!;
    const ctrl = adapter.controllers.get(taskId)!;
    ctrl.emit({ type: "output", ts: Date.now(), stream: "stdout", text: "step 1" });

    const out = await tm.status({ taskId, waitMs: 40 });
    expect(out).toContain("wait_outcome: wait_timed_out");
    expect(out).toContain("wait_timed_out: true");
    expect(out).toContain("status: running");
    expect(out).toMatch(/next_offset_line:\s*\d+/);
    expect(tm.getActiveCount()).toBe(1);
  });

  it("handles pre-aborted and mid-wait AbortSignal without cancelling the underlying task", async () => {
    const { workdir, tm } = await setupTaskManager();

    const runOut = await tm.run({
      providerId: "fake",
      prompt: "abort test",
      workdir,
      async: true,
      isolation: "none",
    });
    const taskId = runOut.match(/task_id:\s*(\S+)/)![1]!;

    // Pre-aborted
    const preAborted = new AbortController();
    preAborted.abort();
    const preOut = await tm.status({ taskId, waitMs: 5_000, signal: preAborted.signal });
    expect(preOut).toContain("wait_outcome: wait_aborted");
    expect(preOut).toContain("elapsed_ms: 0");
    expect(tm.getActiveCount()).toBe(1);

    // Mid-wait abort
    const midAbort = new AbortController();
    const waitPromise = tm.status({ taskId, waitMs: 5_000, signal: midAbort.signal });
    setTimeout(() => midAbort.abort(), 30);

    const midOut = await waitPromise;
    expect(midOut).toContain("wait_outcome: wait_aborted");
    expect(midOut).toContain("status: running");
    expect(tm.getActiveCount()).toBe(1);
  });

  it("unblocks active waiters cleanly on shutdown() without SQLite closed-DB errors", async () => {
    const { workdir, tm } = await setupTaskManager();

    const runOut = await tm.run({
      providerId: "fake",
      prompt: "shutdown race",
      workdir,
      async: true,
      isolation: "none",
    });
    const taskId = runOut.match(/task_id:\s*(\S+)/)![1]!;

    const waitPromise = tm.status({ taskId, waitMs: 10_000 });
    await new Promise((r) => setTimeout(r, 20));
    await tm.shutdown();

    const out = await waitPromise;
    expect(out).toContain("wait_outcome: daemon_shutdown");
    expect(out).toContain("wait_timed_out: false");
    expect(out).toContain(`task_id: ${taskId}`);
  });

  it("does not emit orphaned progress notifications on agent_run(async: true) and streams progress on grouped agent_status(wait_ms)", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const workdir = path.join(dir, "proj");
    fs.mkdirSync(workdir, { recursive: true });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir },
      security: { allowedRoots: [dir] },
      skills: { roots: [] },
      providers: {
        fake: { id: "fake", transport: "cli", command: "controlled-cli" },
      },
      permissions: {
        toolExposure: "grouped",
        allowActions: ["*"],
        denyActions: [],
        readOnlyMode: false,
        auditLog: true,
      },
    });

    const core = createRuntimeCore(config);
    const adapter = new ControlledAdapter();
    core.registry.registerAdapter(adapter);
    await core.taskManager.init();

    const server = createMcpServerForRuntime(core);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "wait-test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    cleanups.push(async () => {
      await client.close();
      await server.close();
      await core.processRegistry.shutdown();
      await core.taskManager.shutdown();
      await core.mcpProxy.closeAll();
    });

    // 1. agent_run(async: true) must NOT send progress notifications
    const runProgress: string[] = [];
    const runRes = await client.callTool(
      {
        name: "gemini_use_write",
        arguments: {
          action: "agent_run",
          params: { provider: "fake", prompt: "async no leak", workdir, async: true, isolation: "none" },
        },
      },
      undefined,
      {
        onprogress: (p) => {
          if (p.message) runProgress.push(p.message);
        },
      }
    );
    expect(runRes.isError).toBeFalsy();
    const runText = (runRes.content as Array<{ text: string }>)[0]!.text;
    const taskId = runText.match(/task_id:\s*(\S+)/)![1]!;

    const ctrl = adapter.controllers.get(taskId)!;
    ctrl.emit({ type: "progress", ts: Date.now(), phase: "init", message: "after async return" });
    await new Promise((r) => setTimeout(r, 20));
    expect(runProgress).toEqual([]);

    // 2. agent_status(wait_ms) under gemini_use_read works even in readOnlyMode and streams progress
    core.permissionEngine.setReadOnlyOverride(true);
    const waitProgress: string[] = [];
    const waitCall = client.callTool(
      {
        name: "gemini_use_read",
        arguments: {
          action: "agent_status",
          params: { task_id: taskId, wait_ms: 5_000 },
        },
      },
      undefined,
      {
        onprogress: (p) => {
          if (p.message) waitProgress.push(p.message);
        },
      }
    );

    setTimeout(() => {
      ctrl.emit({ type: "progress", ts: Date.now(), phase: "test", message: "running unit tests" });
      ctrl.resolve({ exitCode: 0, summary: "passed" });
    }, 30);

    const waitRes = await waitCall;
    expect(waitRes.isError).toBeFalsy();
    const waitText = (waitRes.content as Array<{ text: string }>)[0]!.text;
    expect(waitText).toContain("wait_outcome: completed");
    expect(waitText).toContain("status: completed");
    expect(waitProgress.some((m) => m.includes("running unit tests"))).toBe(true);
  });

  it("handles mid-wait failed, provider timed_out, cancel, concurrent waiters, and wait_ms=0", async () => {
    const { workdir, tm, adapter } = await setupTaskManager();

    // 1. wait_ms: 0 returns instant snapshot without wait_outcome header
    const run0 = await tm.run({ providerId: "fake", prompt: "instant", workdir, async: true, isolation: "none" });
    const id0 = run0.match(/task_id:\s*(\S+)/)![1]!;
    const snap0 = await tm.status({ taskId: id0, waitMs: 0 });
    expect(snap0).toContain("status: running");
    expect(snap0).not.toContain("wait_outcome:");

    // 2. Mid-wait failed unblocks with status: failed and wait_timed_out: false
    const wFail = tm.status({ taskId: id0, waitMs: 5_000 });
    setTimeout(() => adapter.controllers.get(id0)!.resolve({ exitCode: 1, summary: "compile err" }), 20);
    const outFail = await wFail;
    expect(outFail).toContain("wait_outcome: completed");
    expect(outFail).toContain("wait_timed_out: false");
    expect(outFail).toContain("status: failed");
    expect(outFail).toContain("exit_code: 1");

    // 3. Mid-wait provider timeout distinguishes task status: timed_out from wait_timed_out: false
    const runT = await tm.run({
      providerId: "fake",
      prompt: "task timeout",
      workdir,
      async: true,
      isolation: "none",
      timeoutMs: 40,
    });
    const idT = runT.match(/task_id:\s*(\S+)/)![1]!;
    const outT = await tm.status({ taskId: idT, waitMs: 5_000 });
    expect(outT).toContain("wait_outcome: completed");
    expect(outT).toContain("wait_timed_out: false");
    expect(outT).toContain("status: timed_out");

    // 4. Mid-wait cancel wakes waiter immediately, and concurrent waiter abort leaves sibling intact
    const runC = await tm.run({ providerId: "fake", prompt: "cancel me", workdir, async: true, isolation: "none" });
    const idC = runC.match(/task_id:\s*(\S+)/)![1]!;
    const abortA = new AbortController();
    const wA = tm.status({ taskId: idC, waitMs: 5_000, signal: abortA.signal });
    const wB = tm.status({ taskId: idC, waitMs: 5_000 });
    setTimeout(() => abortA.abort(), 15);
    setTimeout(() => void tm.status({ taskId: idC, cancel: true }), 35);

    const [outA, outB] = await Promise.all([wA, wB]);
    expect(outA).toContain("wait_outcome: wait_aborted");
    expect(outB).toContain("wait_outcome: completed");
    expect(outB).toContain("status: cancelled");
  });

  it("fires notifyOnComplete only for unwatched non-cancelled tasks and suppresses when watched or sync", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const workdir = path.join(dir, "proj");
    fs.mkdirSync(workdir, { recursive: true });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir, maxConcurrentTasks: 4, notifyOnComplete: true },
      security: { allowedRoots: [dir] },
      providers: {
        fake: { id: "fake", transport: "cli", command: "controlled-cli" },
      },
    });

    const registry = new ProviderRegistry(config.providers);
    const adapter = new ControlledAdapter();
    registry.registerAdapter(adapter);

    const notifications: Array<{ taskId: string; status: string }> = [];
    const tm = new TaskManager(config, registry, {
      notifyFn: (n) => notifications.push({ taskId: n.taskId, status: n.status }),
    });
    cleanups.push(() => tm.shutdown());
    await tm.init();

    // (a) Unwatched async task -> fires notification
    const r1 = await tm.run({ providerId: "fake", prompt: "unwatched", workdir, async: true, isolation: "none" });
    const id1 = r1.match(/task_id:\s*(\S+)/)![1]!;
    adapter.controllers.get(id1)!.resolve({ exitCode: 0, summary: "done" });
    await new Promise((r) => setTimeout(r, 40));
    expect(notifications).toEqual([{ taskId: id1, status: "completed" }]);

    // (b) Actively watched async task -> suppressed
    const r2 = await tm.run({ providerId: "fake", prompt: "watched", workdir, async: true, isolation: "none" });
    const id2 = r2.match(/task_id:\s*(\S+)/)![1]!;
    const w2 = tm.status({ taskId: id2, waitMs: 5_000 });
    setTimeout(() => adapter.controllers.get(id2)!.resolve({ exitCode: 0, summary: "watched done" }), 20);
    await w2;
    expect(notifications).toHaveLength(1);

    // (c) Cancelled async task -> suppressed
    const r3 = await tm.run({ providerId: "fake", prompt: "cancelled", workdir, async: true, isolation: "none" });
    const id3 = r3.match(/task_id:\s*(\S+)/)![1]!;
    await tm.status({ taskId: id3, cancel: true });
    await new Promise((r) => setTimeout(r, 40));
    expect(notifications).toHaveLength(1);

    // (d) Sync agent_run(async: false) -> suppressed
    const syncPromise = tm.run({ providerId: "fake", prompt: "sync", workdir, async: false, isolation: "none" });
    await new Promise((r) => setTimeout(r, 15));
    const id4 = [...adapter.controllers.keys()].find((k) => ![id1, id2, id3].includes(k))!;
    adapter.controllers.get(id4)!.resolve({ exitCode: 0, summary: "sync done" });
    const syncOut = await syncPromise;
    expect(syncOut).toContain("status: completed");
    expect(notifications).toHaveLength(1);
  });

  it("returns structured JSONL events (not live preview) when woken early by cancel before handle.done settles", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const workdir = path.join(dir, "proj");
    fs.mkdirSync(workdir, { recursive: true });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir, maxConcurrentTasks: 4 },
      security: { allowedRoots: [dir] },
      providers: {
        slowcancel: { id: "slowcancel", transport: "cli", command: "slow-cli" },
      },
    });

    const registry = new ProviderRegistry(config.providers);
    let resolveDone!: (res: { exitCode: number | null; summary?: string }) => void;
    registry.registerAdapter({
      transport: "cli",
      checkHealth: async () => ({ available: true, detail: "ok" }),
      start: async (_manifest, _req, onEvent) => {
        onEvent({ type: "started", ts: Date.now(), pid: 7777 });
        const done = new Promise<{ exitCode: number | null; summary?: string }>((r) => {
          resolveDone = r;
        });
        return {
          pid: 7777,
          pgid: 7777,
          processCmd: "slow-cli",
          done,
          // Simulate lagging subprocess teardown where handle.done does not resolve immediately
          cancel: async () => {},
        };
      },
    });

    const tm = new TaskManager(config, registry);
    cleanups.push(async () => {
      resolveDone({ exitCode: -1, summary: "torn down" });
      await tm.shutdown();
    });
    await tm.init();

    const runOut = await tm.run({
      providerId: "slowcancel",
      prompt: "laggy cancel",
      workdir,
      async: true,
      isolation: "none",
    });
    const taskId = runOut.match(/task_id:\s*(\S+)/)![1]!;

    const waiter = tm.status({ taskId, waitMs: 5_000 });
    setTimeout(() => void tm.status({ taskId, cancel: true }), 20);

    const out = await waiter;
    expect(out).toContain("wait_outcome: completed");
    expect(out).toContain("status: cancelled");
    expect(out).toContain("next_offset_line:");
    expect(out).not.toContain("--- live output preview ---");
  });
});
