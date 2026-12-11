import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-tm-test-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

class FakeAdapter implements AgentAdapter {
  readonly transport = "cli" as const;
  public nextMode: "fast" | "hang" | "throw" = "fast";
  public cancelledTasks: string[] = [];

  async checkHealth() {
    return { available: true, detail: "fake ok" };
  }

  async start(
    _manifest: ProviderManifest,
    req: AgentRunRequest,
    onEvent: (ev: NormalizedAgentEvent) => void
  ): Promise<RunningHandle> {
    if (this.nextMode === "throw") {
      throw new Error("boom on start");
    }

    onEvent({ type: "started", ts: Date.now(), sessionId: "fake-sess-1" });
    onEvent({ type: "output", ts: Date.now(), stream: "stdout", text: `echo:${req.prompt}` });

    if (this.nextMode === "fast") {
      return {
        pid: 12345,
        pgid: 12345,
        processCmd: "fake-cli",
        done: Promise.resolve({ exitCode: 0, sessionId: "fake-sess-1", summary: "done" }),
        cancel: async () => {
          this.cancelledTasks.push(req.taskId);
        },
      };
    }

    let resolveDone!: (res: { exitCode: number | null }) => void;
    const done = new Promise<{ exitCode: number | null }>((r) => {
      resolveDone = r;
    });
    return {
      pid: 23456,
      pgid: 23456,
      processCmd: "fake-cli",
      done,
      cancel: async () => {
        this.cancelledTasks.push(req.taskId);
        resolveDone({ exitCode: -1 });
      },
    };
  }
}

describe("TaskManager", () => {
  it("runs sync/async tasks, enforces CONCURRENCY_LIMIT, cancels active tasks, and skips checkpoint on non-Git dirs", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const workdir = path.join(dir, "non-git");
    fs.mkdirSync(workdir, { recursive: true });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir, maxConcurrentTasks: 1 },
      security: { allowedRoots: [dir] },
      providers: {
        fake: {
          id: "fake",
          transport: "cli",
          command: "fake-cli",
        },
      },
    });

    const registry = new ProviderRegistry(config.providers);
    const fakeAdapter = new FakeAdapter();
    registry.registerAdapter(fakeAdapter);

    const tm = new TaskManager(config, registry);
    cleanups.push(() => tm.shutdown());
    await tm.init();

    // Empty status listing
    expect(await tm.status({})).toContain("No agent tasks recorded");

    // Sync run on non-Git dir skips checkpoint gracefully
    const syncOut = await tm.run({
      providerId: "fake",
      prompt: "hello sync",
      workdir,
      async: false,
      isolation: "checkpoint",
    });
    expect(syncOut).toContain("status: completed");
    expect(syncOut).toContain("session_id: fake-sess-1");
    expect(syncOut).toContain("echo:hello sync");

    // Hanging async task occupies concurrency slot
    fakeAdapter.nextMode = "hang";
    const asyncOut = await tm.run({
      providerId: "fake",
      prompt: "long job",
      workdir,
      async: true,
      isolation: "checkpoint",
    });
    expect(asyncOut).toContain("checkpoint skipped: NOT_GIT_REPO");
    const taskId = asyncOut.match(/task_id:\s*(\S+)/)?.[1];
    expect(taskId).toBeTruthy();
    expect(tm.getActiveCount()).toBe(1);

    // Second concurrent task hits CONCURRENCY_LIMIT
    await expect(
      tm.run({ providerId: "fake", prompt: "second", workdir, async: true })
    ).rejects.toMatchObject({ code: "CONCURRENCY_LIMIT" });

    // Cancel running task
    const cancelledOut = await tm.status({ taskId: taskId!, cancel: true });
    expect(cancelledOut).toContain("status: cancelled");
    expect(fakeAdapter.cancelledTasks).toContain(taskId!);

    // Unknown taskId throws NOT_FOUND
    await expect(tm.status({ taskId: "does-not-exist" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // Adapter start error marks task failed
    fakeAdapter.nextMode = "throw";
    await expect(
      tm.run({ providerId: "fake", prompt: "fail", workdir, async: true, isolation: "none" })
    ).rejects.toThrow(/boom on start/);
    const listOut = await tm.status({});
    expect(listOut).toContain("failed");
  });

  it("creates a real Git checkpoint when isolation=checkpoint on a Git repo", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "v1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir },
      security: { allowedRoots: [dir] },
      providers: { fake: { id: "fake", transport: "cli", command: "fake-cli" } },
    });

    const registry = new ProviderRegistry(config.providers);
    registry.registerAdapter(new FakeAdapter());
    const tm = new TaskManager(config, registry);
    cleanups.push(() => tm.shutdown());
    await tm.init();

    const out = await tm.run({
      providerId: "fake",
      prompt: "git job",
      workdir: repo,
      async: false,
      isolation: "checkpoint",
    });
    expect(out).toMatch(/checkpoint_id:\s*cp-/);
    expect(out).toContain("status: completed");
  });

  it("enforces hard timeout on async tasks via options.timeoutMs and manifest.timeoutMs", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const workdir = path.join(dir, "proj");
    fs.mkdirSync(workdir, { recursive: true });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir, maxConcurrentTasks: 2 },
      security: { allowedRoots: [dir] },
      providers: {
        fake: { id: "fake", transport: "cli", command: "fake-cli", timeoutMs: 80 },
      },
    });

    const registry = new ProviderRegistry(config.providers);
    const fakeAdapter = new FakeAdapter();
    fakeAdapter.nextMode = "hang";
    registry.registerAdapter(fakeAdapter);

    const tm = new TaskManager(config, registry);
    cleanups.push(() => tm.shutdown());
    await tm.init();

    // Explicit options.timeoutMs
    const out1 = await tm.run({
      providerId: "fake",
      prompt: "hang explicit",
      workdir,
      async: true,
      isolation: "none",
      timeoutMs: 60,
    });
    const taskId1 = out1.match(/task_id:\s*(\S+)/)?.[1]!;
    await new Promise((r) => setTimeout(r, 180));
    const status1 = await tm.status({ taskId: taskId1, offsetLine: 0 });
    expect(status1).toContain("status: timed_out");
    expect(status1).toContain('"code":"TIMEOUT"');
    expect(fakeAdapter.cancelledTasks).toContain(taskId1);
    expect(tm.getActiveCount()).toBe(0);

    // Fallback to manifest.timeoutMs
    const out2 = await tm.run({
      providerId: "fake",
      prompt: "hang manifest",
      workdir,
      async: true,
      isolation: "none",
    });
    const taskId2 = out2.match(/task_id:\s*(\S+)/)?.[1]!;
    await new Promise((r) => setTimeout(r, 200));
    const status2 = await tm.status({ taskId: taskId2 });
    expect(status2).toContain("status: timed_out");
    expect(tm.getActiveCount()).toBe(0);
  });

  it("ignores non-positive or NaN timeoutMs without firing immediately", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const workdir = path.join(dir, "proj");
    fs.mkdirSync(workdir, { recursive: true });

    const config = GlobalConfigSchema.parse({
      runtime: { stateDir },
      security: { allowedRoots: [dir] },
      providers: {
        fake: { id: "fake", transport: "cli", command: "fake-cli" },
      },
    });

    const registry = new ProviderRegistry(config.providers);
    const fakeAdapter = new FakeAdapter();
    fakeAdapter.nextMode = "hang";
    registry.registerAdapter(fakeAdapter);

    const tm = new TaskManager(config, registry);
    cleanups.push(() => tm.shutdown());
    await tm.init();

    const out = await tm.run({
      providerId: "fake",
      prompt: "bad timeout",
      workdir,
      async: true,
      isolation: "none",
      timeoutMs: Number.NaN,
    });
    const taskId = out.match(/task_id:\s*(\S+)/)?.[1]!;
    await new Promise((r) => setTimeout(r, 60));
    expect(tm.getActiveCount()).toBe(1);
    const cancelled = await tm.status({ taskId, cancel: true });
    expect(cancelled).toContain("status: cancelled");
  });
});
