import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

const activePgids = new Set<number>();
let exitHooksRegistered = false;
const isWindows = process.platform === "win32";

function killWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
      activePgids.delete(pid);
      resolve();
    });
  });
}

export function killProcessGroup(pgid: number, graceMs = 2_000): Promise<void> {
  if (isWindows) {
    return killWindowsTree(pgid);
  }

  return new Promise((resolve) => {
    try {
      process.kill(-pgid, "SIGTERM");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        activePgids.delete(pgid);
        resolve();
        return;
      }
      try {
        process.kill(pgid, "SIGTERM");
      } catch {
        activePgids.delete(pgid);
        resolve();
        return;
      }
    }

    const timer = setTimeout(() => {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        try {
          process.kill(pgid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      activePgids.delete(pgid);
      resolve();
    }, graceMs);
    timer.unref();
  });
}

export function killAllActiveProcessGroups(): void {
  for (const pgid of Array.from(activePgids)) {
    if (isWindows) {
      execFile("taskkill", ["/PID", String(pgid), "/T", "/F"], { windowsHide: true }, () => {});
    } else {
      try {
        process.kill(-pgid, "SIGTERM");
      } catch {
        try {
          process.kill(pgid, "SIGTERM");
        } catch {
          // ignore
        }
      }
    }
    activePgids.delete(pgid);
  }
}

export function registerProcessCleanupHooks(): void {
  if (exitHooksRegistered) return;
  exitHooksRegistered = true;

  const cleanup = () => {
    killAllActiveProcessGroups();
  };

  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });
  process.once("exit", cleanup);
}

export function spawnInProcessGroup(
  command: string,
  args: string[],
  options: Omit<SpawnOptions, "detached"> = {}
): ChildProcess {
  const child = spawn(command, args, {
    ...options,
    detached: !isWindows,
    windowsHide: true,
  });

  if (child.pid !== undefined) {
    const pgid = child.pid;
    activePgids.add(pgid);
    const untrack = () => activePgids.delete(pgid);
    child.once("close", untrack);
    child.once("error", untrack);
  }

  return child;
}
