import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { killProcessGroup, spawnInProcessGroup } from "../../src/runtime/process-group.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-pg-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("process-group cleanup", () => {
  it("terminates both parent and spawned child process in the same process group", async () => {
    const dir = makeTmpDir();
    const pidFile = path.join(dir, "child.pid");

    const script = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
      setInterval(() => {}, 1000);
    `;

    const parent = spawnInProcessGroup(process.execPath, ["-e", script], { stdio: "ignore" });
    expect(parent.pid).toBeDefined();

    // Wait for grandchild pid file
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    expect(isPidAlive(parent.pid!)).toBe(true);
    expect(isPidAlive(childPid)).toBe(true);

    await killProcessGroup(parent.pid!, 300);

    // Give OS a brief moment to reap
    const reapDeadline = Date.now() + 3_000;
    while ((isPidAlive(parent.pid!) || isPidAlive(childPid)) && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(isPidAlive(parent.pid!)).toBe(false);
    expect(isPidAlive(childPid)).toBe(false);
  }, 15_000);
});
