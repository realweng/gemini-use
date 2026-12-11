import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_CALL_TOOL_MAX_TOTAL_TIMEOUT_MS,
  BRIDGE_CALL_TOOL_TIMEOUT_MS,
  buildBridgeCallToolOptions,
  computeEndpointHash,
  ensureDaemonRunning,
  isAutoStartEnabled,
  isLoopbackHostname,
  normalizeHostname,
  probeDaemonHealth,
  resolveHealthUrl,
} from "../../src/transport/stdio-bridge.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-bridge-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("stdio-bridge helpers & security guards", () => {
  it("resolves /health URL, normalizes hostnames, checks loopback, and parses auto-start env", () => {
    expect(resolveHealthUrl("http://localhost:3847/mcp")).toBe("http://localhost:3847/health");
    expect(normalizeHostname("[::1]")).toBe("::1");
    expect(normalizeHostname("LOCALHOST")).toBe("localhost");

    const v4Loopback = ["127", "0", "0", "1"].join(".");
    const wildcardHost = ["0", "0", "0", "0"].join(".");
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname(v4Loopback)).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname(wildcardHost)).toBe(false);
    expect(isLoopbackHostname("remote-host.local")).toBe(false);

    expect(isAutoStartEnabled({})).toBe(true);
    expect(isAutoStartEnabled({ GEMINI_USE_AUTO_START_DAEMON: "   " })).toBe(true);
    expect(isAutoStartEnabled({ GEMINI_USE_AUTO_START_DAEMON: "true" })).toBe(true);
    expect(isAutoStartEnabled({ GEMINI_USE_AUTO_START_DAEMON: "false" })).toBe(false);
    expect(isAutoStartEnabled({ GEMINI_USE_AUTO_START_DAEMON: "0" })).toBe(false);
    expect(isAutoStartEnabled({ GEMINI_USE_AUTO_START_DAEMON: "no" })).toBe(false);
    expect(isAutoStartEnabled({ GEMINI_USE_AUTO_START_DAEMON: "OFF" })).toBe(false);

    expect(computeEndpointHash("http://localhost:3847/mcp")).not.toBe(
      computeEndpointHash("http://localhost:3848/mcp")
    );
  });

  it("verifies /health service identity (name === gemini-use) and cancels non-2xx bodies", async () => {
    const cancelSpy = vi.fn(async () => {});
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, name: "gemini-use" }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, name: "foreign-service" }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: false,
        body: { cancel: cancelSpy },
      } as unknown as Response);

    expect(await probeDaemonHealth("http://localhost:3847/health", 500)).toBe(true);
    expect(await probeDaemonHealth("http://localhost:3847/health", 500)).toBe(false);
    expect(await probeDaemonHealth("http://localhost:3847/health", 500)).toBe(false);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3847/health",
      expect.objectContaining({ method: "GET", redirect: "error" })
    );
  });

  it("refuses to auto-start daemon for non-loopback hosts", async () => {
    const stateDir = makeTmpDir();
    const spawnSpy = vi.fn(() => ({ pid: 999 }));

    await expect(
      ensureDaemonRunning(
        { daemonUrl: "http://remote-host.local:3847/mcp", stateDir },
        { probe: async () => false, spawnDaemon: spawnSpy }
      )
    ).rejects.toThrow(/non-loopback host/);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("strips IPv6 brackets from hostname before spawning daemon", async () => {
    const stateDir = makeTmpDir();
    const ipv6Host = "::1";
    const daemonUrl = `http://[${ipv6Host}]:3847/mcp`;

    let healthy = false;
    const spawnSpy = vi.fn(() => {
      healthy = true;
      return { pid: 7777 };
    });

    const res = await ensureDaemonRunning(
      { daemonUrl, stateDir, startupTimeoutMs: 2_000 },
      { probe: async () => healthy, spawnDaemon: spawnSpy, pollIntervalMs: 10 }
    );

    expect(res).toEqual({ started: true, reused: false, pid: 7777 });
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ host: "::1", port: "3847" })
    );
  });
});

describe("stdio-bridge daemon auto-start & concurrency", () => {
  it("reuses an already-running daemon without spawning", async () => {
    const stateDir = makeTmpDir();
    const spawnSpy = vi.fn(() => ({ pid: 12345 }));

    const result = await ensureDaemonRunning(
      { daemonUrl: "http://localhost:3847/mcp", stateDir },
      { probe: async () => true, spawnDaemon: spawnSpy }
    );

    expect(result).toEqual({ started: false, reused: true });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("throws accurate reason when daemon is down and autoStartDaemon is false", async () => {
    const stateDir = makeTmpDir();
    await expect(
      ensureDaemonRunning(
        { daemonUrl: "http://localhost:3847/mcp", stateDir, autoStartDaemon: false },
        { probe: async () => false }
      )
    ).rejects.toThrow(/autoStartDaemon option is false/);
  });

  it("waits for another live session holding a fresh per-endpoint lock without spawning", async () => {
    const stateDir = makeTmpDir();
    const daemonUrl = "http://localhost:3847/mcp";
    const lockPath = path.join(stateDir, `daemon-${computeEndpointHash(daemonUrl)}.lock`);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "other-session", startedAt: Date.now() }),
      "utf8"
    );

    let calls = 0;
    const spawnSpy = vi.fn(() => ({ pid: 555 }));
    const result = await ensureDaemonRunning(
      { daemonUrl, stateDir, startupTimeoutMs: 2_000 },
      {
        probe: async () => {
          calls++;
          return calls >= 3;
        },
        spawnDaemon: spawnSpy,
        isPidAlive: () => true,
        pollIntervalMs: 10,
      }
    );

    expect(result).toEqual({ started: false, reused: true });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("spawns strictly once across 5 concurrent cold-start sessions", async () => {
    const stateDir = makeTmpDir();
    const daemonUrl = "http://localhost:3847/mcp";
    const lockPath = path.join(stateDir, `daemon-${computeEndpointHash(daemonUrl)}.lock`);

    let healthy = false;
    const spawnSpy = vi.fn(() => {
      setTimeout(() => {
        healthy = true;
      }, 40);
      return { pid: 4242 };
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        ensureDaemonRunning(
          { daemonUrl, stateDir, startupTimeoutMs: 3_000 },
          {
            probe: async () => healthy,
            spawnDaemon: spawnSpy,
            isPidAlive: () => true,
            pollIntervalMs: 10,
          }
        )
      )
    );

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.started)).toHaveLength(1);
    expect(results.filter((r) => r.reused)).toHaveLength(4);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("atomically reclaims a dead-PID lock across 4 concurrent contenders and spawns once", async () => {
    const stateDir = makeTmpDir();
    const daemonUrl = "http://localhost:3847/mcp";
    const lockPath = path.join(stateDir, `daemon-${computeEndpointHash(daemonUrl)}.lock`);
    const deadPid = 999_999;

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, token: "crashed-leader", startedAt: Date.now() }),
      "utf8"
    );

    let healthy = false;
    const spawnSpy = vi.fn(() => {
      setTimeout(() => {
        healthy = true;
      }, 40);
      return { pid: 8888 };
    });

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        ensureDaemonRunning(
          { daemonUrl, stateDir, startupTimeoutMs: 3_000 },
          {
            probe: async () => healthy,
            spawnDaemon: spawnSpy,
            isPidAlive: (pid) => pid !== deadPid,
            pollIntervalMs: 10,
          }
        )
      )
    );

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.started)).toHaveLength(1);
    expect(results.filter((r) => r.reused)).toHaveLength(3);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("fails fast when auto-started daemon exits prematurely and releases lock", async () => {
    const stateDir = makeTmpDir();
    const daemonUrl = "http://localhost:3847/mcp";
    const lockPath = path.join(stateDir, `daemon-${computeEndpointHash(daemonUrl)}.lock`);

    const start = Date.now();
    await expect(
      ensureDaemonRunning(
        { daemonUrl, stateDir, startupTimeoutMs: 5_000 },
        {
          probe: async () => false,
          spawnDaemon: () => ({
            pid: 31337,
            earlyFailure: new Promise<string>((resolve) => {
              setTimeout(
                () => resolve("Auto-started daemon exited prematurely (code=1, signal=null)."),
                30
              );
            }),
          }),
          pollIntervalMs: 20,
        }
      )
    ).rejects.toThrow(/exited prematurely.*code=1/);

    expect(Date.now() - start).toBeLessThan(1_000);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("forwards signal, long timeouts, resetTimeoutOnProgress, and optional onprogress in buildBridgeCallToolOptions", async () => {
    const controller = new AbortController();

    const withoutToken = buildBridgeCallToolOptions({ signal: controller.signal });
    expect(withoutToken).toEqual({
      timeout: BRIDGE_CALL_TOOL_TIMEOUT_MS,
      resetTimeoutOnProgress: true,
      maxTotalTimeout: BRIDGE_CALL_TOOL_MAX_TOTAL_TIMEOUT_MS,
      signal: controller.signal,
    });
    expect(withoutToken.onprogress).toBeUndefined();

    const forwarded: unknown[] = [];
    const withToken = buildBridgeCallToolOptions({
      _meta: { progressToken: "tok-99" },
      signal: controller.signal,
      sendNotification: async (n) => {
        forwarded.push(n);
      },
    });
    expect(withToken.timeout).toBe(360_000);
    expect(withToken.resetTimeoutOnProgress).toBe(true);
    expect(withToken.maxTotalTimeout).toBe(660_000);
    expect(withToken.signal).toBe(controller.signal);
    expect(typeof withToken.onprogress).toBe("function");

    withToken.onprogress!({ progress: 3, total: 10, message: "working" });
    expect(forwarded).toEqual([
      {
        method: "notifications/progress",
        params: {
          progressToken: "tok-99",
          progress: 3,
          total: 10,
          message: "working",
        },
      },
    ]);
  });
});
