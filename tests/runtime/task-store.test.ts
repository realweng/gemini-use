import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../../src/runtime/task-store.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-store-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TaskStore (node:sqlite)", () => {
  it("persists tasks, reconciles dead CLI & stale HTTP tasks as orphaned, and purges expired logs", async () => {
    const dir = makeTmpDir();
    const store = new TaskStore(dir);

    const httpLog = store.getLogPath("t3-1");
    fs.writeFileSync(httpLog, '{"seq":1}\n', "utf8");

    store.insert({
      task_id: "t3-1",
      provider_id: "t3code",
      transport: "http",
      workdir: dir,
      prompt: "run http",
      status: "running",
      pid: null,
      pgid: null,
      process_cmd: null,
      external_id: "ext-1",
      session_id: null,
      checkpoint_id: null,
      exit_code: null,
      log_path: httpLog,
      started_at: Date.now() - 100 * 3600 * 1000,
      finished_at: null,
    });

    const deadCliLog = store.getLogPath("cli-dead");
    fs.writeFileSync(deadCliLog, '{"seq":1}\n', "utf8");

    store.insert({
      task_id: "cli-dead",
      provider_id: "agy",
      transport: "cli",
      workdir: dir,
      prompt: "run cli",
      status: "running",
      pid: 999999,
      pgid: 999999,
      process_cmd: "agy",
      external_id: null,
      session_id: null,
      checkpoint_id: "cp-1",
      exit_code: null,
      log_path: deadCliLog,
      started_at: Date.now(),
      finished_at: null,
    });

    const reconciled = await store.reconcileRunningOnStartup();
    expect(reconciled).toBe(2);
    expect(store.get("t3-1")?.status).toBe("orphaned");
    expect(store.get("cli-dead")?.status).toBe("orphaned");

    const purged = await store.purgeExpired(72);
    expect(purged).toBe(1);
    expect(store.get("t3-1")).toBeNull();
    expect(fs.existsSync(httpLog)).toBe(false);
    expect(store.get("cli-dead")).not.toBeNull();

    store.close();
  });
});
