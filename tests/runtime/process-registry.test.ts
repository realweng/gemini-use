import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseLoopbackHealthCheck,
  ProcessRegistry,
  stripAnsiAndCarriageReturns,
  validateProcessId,
} from "../../src/runtime/process-registry.js";
import { TaskStore } from "../../src/runtime/task-store.js";
import { PathGuard } from "../../src/security/path-guard.js";
import { handleProcessControl, handleProcessInspect } from "../../src/tools/process.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-proc-test-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("ProcessRegistry & process_inspect / process_control", () => {
  it("validates process IDs and blocks SSRF in loopback health checks", () => {
    expect(validateProcessId("web-dev_1.0")).toBe("web-dev_1.0");
    expect(() => validateProcessId("../../.zshrc")).toThrow(/Invalid process id/);
    expect(() => validateProcessId("-bad")).toThrow(/Invalid process id/);

    expect(parseLoopbackHealthCheck("tcp:5173")).toMatchObject({ kind: "tcp", port: 5173 });
    expect(parseLoopbackHealthCheck("http://localhost:3000/health")).toMatchObject({
      kind: "http",
      host: "localhost",
      port: 3000,
    });

    expect(() => parseLoopbackHealthCheck("http://169.254.169.254/latest")).toThrow(/SSRF/);
    expect(() => parseLoopbackHealthCheck("http://localhost@evil.com:3000/")).toThrow(/userinfo/);
    expect(() => parseLoopbackHealthCheck("https://localhost:3000/")).toThrow(/Only http/);
    expect(() => parseLoopbackHealthCheck("tcp:99999")).toThrow(/out of range/);
  });

  it("strips ANSI escapes and carriage-return spinner frames", () => {
    const raw = "\x1b[32mREADY\x1b[0m\nloading 10%\rloading 100%\ndone";
    expect(stripAnsiAndCarriageReturns(raw)).toBe("READY\nloading 100%\ndone");
  });

  it("starts a loopback HTTP server, verifies 302 redirect=manual health, tails cursor logs, rotates on restart, and stops cleanly", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const store = new TaskStore(stateDir);
    const registry = new ProcessRegistry({
      store,
      pathGuard: new PathGuard([dir]),
      stateDir,
      isDaemonMode: true,
      maxConcurrent: 2,
    });
    cleanups.push(async () => {
      await registry.shutdown();
      store.close();
    });
    await registry.init();

    // Find a free ephemeral port
    const probeSrv = http.createServer();
    await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", () => r()));
    const port = (probeSrv.address() as { port: number }).port;
    await new Promise<void>((r) => probeSrv.close(() => r()));

    const script = path.join(dir, "srv.mjs");
    fs.writeFileSync(
      script,
      `import http from "node:http";
const srv = http.createServer((req, res) => {
  res.writeHead(302, { Location: "http://example.com/blocked" });
  res.end();
});
srv.listen(${port}, "127.0.0.1", () => {
  console.log("\\x1b[32mSERVER_UP\\x1b[0m");
});
`,
      "utf8"
    );

    const startJson = JSON.parse(
      await handleProcessControl(
        { processRegistry: registry },
        {
          action: "start",
          id: "web-dev",
          command: process.execPath,
          args: [script],
          cwd: dir,
          health_check: `http://127.0.0.1:${port}/`,
          ready_timeout_ms: 10_000,
        }
      )
    );
    expect(startJson.record.status).toBe("running");
    expect(startJson.health.healthy).toBe(true);
    expect(startJson.health.http_status).toBe(302);

    // Concurrent start with same id must fail with PROCESS_ALREADY_RUNNING
    await expect(
      handleProcessControl(
        { processRegistry: registry },
        { action: "start", id: "web-dev", command: process.execPath, args: [script], cwd: dir }
      )
    ).rejects.toMatchObject({ code: "PROCESS_ALREADY_RUNNING" });

    // Read logs with ANSI stripping + cursor
    const logs1 = JSON.parse(
      await handleProcessInspect({ processRegistry: registry }, { action: "logs", id: "web-dev" })
    );
    expect(logs1.output).toContain("SERVER_UP");
    expect(logs1.output).not.toContain("\x1b[32m");
    expect(logs1.next_cursor).toMatch(/^1:\d+$/);

    // Restart bumps log_generation and rotates .log -> .log.1
    const restartJson = JSON.parse(
      await handleProcessControl(
        { processRegistry: registry },
        { action: "restart", id: "web-dev", ready_timeout_ms: 10_000 }
      )
    );
    expect(restartJson.record.log_generation).toBe(2);
    expect(fs.existsSync(`${restartJson.record.log_path}.1`)).toBe(true);

    // Old cursor from generation 1 signals truncation on generation 2
    const logs2 = JSON.parse(
      await handleProcessInspect(
        { processRegistry: registry },
        { action: "logs", id: "web-dev", cursor: logs1.next_cursor }
      )
    );
    expect(logs2.generation).toBe(2);
    expect(logs2.truncated).toBe(true);

    // Stop cleanly and verify stop_reason tombstone
    const stopJson = JSON.parse(
      await handleProcessControl({ processRegistry: registry }, { action: "stop", id: "web-dev" })
    );
    expect(stopJson.record.status).toBe("stopped");
    expect(stopJson.record.stop_reason).toBe("manual_stop");
  });

  it("reaps idle processes after TTL with stop_reason=idle_ttl_expired", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const store = new TaskStore(stateDir);
    const registry = new ProcessRegistry({
      store,
      pathGuard: new PathGuard([dir]),
      stateDir,
      defaultIdleTtlMinutes: 1,
    });
    cleanups.push(async () => {
      await registry.shutdown();
      store.close();
    });
    await registry.init();

    await registry.start({
      id: "idle-job",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: dir,
    });

    // Simulate 2 minutes elapsed without activity (below 90s wake jump threshold by stepping)
    store.updateProcess("idle-job", { last_active_at: Date.now() - 120_000 });
    const reaped = await registry.sweepIdleProcesses(Date.now());
    expect(reaped).toContain("idle-job");

    const st = await registry.status("idle-job");
    expect(st.record?.status).toBe("stopped");
    expect(st.record?.stop_reason).toBe("idle_ttl_expired");
  });

  it("enforces maxConcurrent, case-insensitive id collision, fast-fail on early exit, post-wake grace, and startup orphan reconciliation", async () => {
    const dir = makeTmpDir();
    const stateDir = path.join(dir, "state");
    const store = new TaskStore(stateDir);
    const registry = new ProcessRegistry({
      store,
      pathGuard: new PathGuard([dir]),
      stateDir,
      isDaemonMode: true,
      maxConcurrent: 1,
      defaultIdleTtlMinutes: 1,
    });
    cleanups.push(async () => {
      await registry.shutdown();
      store.close();
    });
    await registry.init();

    // Seed a dead-PID running process directly in SQLite and verify init() reconciles it
    store.reserveProcessForStart(
      {
        id: "ghost-srv",
        pid: 999999,
        pgid: 999999,
        start_time: null,
        cwd: dir,
        command: process.execPath,
        args_json: "[]",
        cmd_fingerprint: process.execPath,
        health_check: null,
        idle_ttl_ms: 60_000,
        log_path: path.join(stateDir, "processes", "ghost-srv.log"),
        status: "running",
        stop_reason: null,
        started_at: Date.now() - 10_000,
        last_active_at: Date.now() - 10_000,
        stopped_at: null,
      },
      5,
      false
    );
    await registry.init();
    const ghost = store.getProcess("ghost-srv");
    expect(ghost?.status).not.toBe("running");

    // Start 1 long-running process
    await registry.start({
      id: "svc-one",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: dir,
    });

    // List & status actions via MCP tool handler
    const listJson = JSON.parse(await handleProcessInspect({ processRegistry: registry }, { action: "list" }));
    expect(listJson.processes.some((p: { id: string }) => p.id === "svc-one")).toBe(true);
    const statusJson = JSON.parse(
      await handleProcessInspect({ processRegistry: registry }, { action: "status", id: "svc-one" })
    );
    expect(statusJson.record.status).toBe("running");

    // Case-insensitive collision rejects SVC-ONE while svc-one is running
    await expect(
      registry.start({
        id: "SVC-ONE",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: dir,
      })
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Second distinct process hits maxConcurrent=1
    await expect(
      registry.start({
        id: "svc-two",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: dir,
      })
    ).rejects.toMatchObject({ code: "PROCESS_LIMIT_REACHED" });

    // Post-wake >90s time jump grants grace instead of immediately reaping
    const now = Date.now();
    store.updateProcess("svc-one", { last_active_at: now - 120_000 });
    const reapedOnWake = await registry.sweepIdleProcesses(now + 120_000);
    expect(reapedOnWake).not.toContain("svc-one");

    await registry.stop("svc-one");

    // Early-exit child aborts health_check probe fast (does not wait full 10s ready_timeout_ms)
    const t0 = Date.now();
    const earlyExit = await registry.start({
      id: "crash-fast",
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      cwd: dir,
      health_check: "tcp:1",
      ready_timeout_ms: 10_000,
    });
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(earlyExit.health?.healthy).toBe(false);
  }, 15_000);
});
