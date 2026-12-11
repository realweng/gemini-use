import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WINDOWS_TOAST_SCRIPT,
  escapePangoMarkup,
  mergeWslEnv,
  sanitizeNotificationText,
  sendTaskCompletionNotification,
} from "../../src/runtime/notify.js";

afterEach(() => {
  vi.useRealTimers();
});

function createMockChild() {
  const unref = vi.fn();
  const kill = vi.fn();
  const listeners = new Map<string, () => void>();
  const once = vi.fn((ev: string, cb: () => void) => {
    listeners.set(ev, cb);
    return undefined as unknown as import("node:child_process").ChildProcess;
  });
  return { unref, kill, once, listeners };
}

describe("sendTaskCompletionNotification", () => {
  it("sanitizes control characters, newlines, NUL bytes, and short maxLen boundaries safely", () => {
    expect(sanitizeNotificationText("line1\r\nline2\0\x07\x1b\t  line3", 100)).toBe(
      "line1 line2 line3"
    );
    expect(sanitizeNotificationText("a".repeat(30), 10)).toBe("aaaaaaa...");
    expect(sanitizeNotificationText("abcdef", 0)).toBe("");
    expect(sanitizeNotificationText("abcdef", 2)).toBe("ab");
    expect(sanitizeNotificationText("abcdef", 3)).toBe("abc");
  });

  it("keeps WINDOWS_TOAST_SCRIPT free of double quotes and escapes Linux Pango markup", () => {
    expect(WINDOWS_TOAST_SCRIPT).not.toContain('"');
    expect(escapePangoMarkup("a && b <T>")).toBe("a &amp;&amp; b &lt;T&gt;");
  });

  it("merges WSLENV entries without duplicating existing keys", () => {
    expect(mergeWslEnv(undefined, ["A/u", "B/u"])).toBe("A/u:B/u");
    expect(mergeWslEnv("PATH/l:A/p", ["A/u", "B/u"])).toBe("PATH/l:A/p:B/u");
    expect(mergeWslEnv("  FOO/u : ", ["BAR/u"])).toBe("FOO/u:BAR/u");
  });

  it("is a no-op on headless Linux (no display/dbus/WSL env) and unsupported platforms", () => {
    const spawnFn = vi.fn();
    sendTaskCompletionNotification(
      { providerId: "claude", taskId: "claude-1234", status: "completed", elapsedMs: 5000 },
      { platform: "linux", env: {}, spawnFn }
    );
    sendTaskCompletionNotification(
      { providerId: "claude", taskId: "claude-1234", status: "completed", elapsedMs: 5000 },
      { platform: "freebsd", env: { DISPLAY: ":0" }, spawnFn }
    );
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("passes dynamic text strictly via osascript argv on macOS with stdio:ignore and unref", () => {
    const child = createMockChild();
    const spawnFn = vi.fn(() => child);

    const injectionPayload = 'done" & do shell script "rm -rf /"\nnext';
    sendTaskCompletionNotification(
      {
        providerId: "claude",
        taskId: "claude-abcd1234",
        status: "completed",
        elapsedMs: 12_400,
        summary: injectionPayload,
      },
      { platform: "darwin", env: {}, spawnFn }
    );

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [file, args, opts] = spawnFn.mock.calls[0]!;
    expect(file).toBe("osascript");
    expect(opts).toEqual({ stdio: "ignore", windowsHide: true });

    const separatorIdx = args.indexOf("--");
    expect(separatorIdx).toBeGreaterThan(0);
    const scriptArgs = args.slice(0, separatorIdx).join(" ");
    expect(scriptArgs).not.toContain("rm -rf");
    expect(scriptArgs).not.toContain("claude-abcd1234");
    expect(args[separatorIdx + 1]).toBe('done" & do shell script "rm -rf /" next');
    expect(args[separatorIdx + 2]).toBe("gemini-use: claude");
    expect(args[separatorIdx + 3]).toBe("claude-abcd1234 (completed, 12s)");
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(child.listeners.has("exit")).toBe(true);
    expect(child.listeners.has("error")).toBe(true);
    child.listeners.get("exit")!();
  });

  it("dispatches notify-send with -- option terminator and Pango-escaped body on Linux desktop sessions", () => {
    for (const env of [
      { DISPLAY: ":0" },
      { WAYLAND_DISPLAY: "wayland-0" },
      { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
    ]) {
      const child = createMockChild();
      const spawnFn = vi.fn(() => child);

      sendTaskCompletionNotification(
        {
          providerId: "-u critical",
          taskId: "codex-99",
          status: "completed",
          elapsedMs: 3_200,
          summary: "--expire-time=0 && Array<string>",
        },
        { platform: "linux", env, spawnFn }
      );

      expect(spawnFn).toHaveBeenCalledTimes(1);
      const [file, args, opts] = spawnFn.mock.calls[0]!;
      expect(file).toBe("notify-send");
      expect(opts).toEqual({ stdio: "ignore", windowsHide: true });
      expect(args).toEqual([
        "-a",
        "gemini-use",
        "--",
        "gemini-use: -u critical",
        "codex-99 (completed, 3s)\n--expire-time=0 &amp;&amp; Array&lt;string&gt;",
      ]);
      expect(child.unref).toHaveBeenCalledTimes(1);
      child.listeners.get("exit")!();
    }
  });

  it("dispatches static WinRT Toast script via powershell.exe and env vars on Windows", () => {
    vi.useFakeTimers();
    const child = createMockChild();
    const spawnFn = vi.fn(() => child);

    const injectionPayload = "</text><audio silent='false'/> $(calc.exe) `whoami`";
    sendTaskCompletionNotification(
      {
        providerId: "codex",
        taskId: "codex-win1",
        status: "failed",
        elapsedMs: 8_900,
        summary: injectionPayload,
      },
      { platform: "win32", env: { SYSTEMROOT: "C:\\Windows" }, spawnFn }
    );

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [file, args, opts] = spawnFn.mock.calls[0]!;
    expect(file).toBe("powershell.exe");
    expect(args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      WINDOWS_TOAST_SCRIPT,
    ]);
    // Dynamic payload must never appear in PowerShell script/args
    expect(args.join(" ")).not.toContain("calc.exe");
    expect(args.join(" ")).not.toContain("codex-win1");
    expect(opts.stdio).toBe("ignore");
    expect(opts.windowsHide).toBe(true);
    expect(opts.env?.SYSTEMROOT).toBe("C:\\Windows");
    expect(opts.env?.GEMINI_USE_NOTIFY_TITLE).toBe("gemini-use: codex");
    expect(opts.env?.GEMINI_USE_NOTIFY_SUBTITLE).toBe("codex-win1 (failed, 9s)");
    expect(opts.env?.GEMINI_USE_NOTIFY_BODY).toBe(injectionPayload);
    expect(opts.env?.WSLENV).toBeUndefined();

    // Default PowerShell timeout is 5000ms
    vi.advanceTimersByTime(4_999);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("routes WSL2 Linux sessions to powershell.exe (with absolute path fallback) and WSLENV bridging", () => {
    const child1 = createMockChild();
    const spawnFn1 = vi.fn(() => child1);

    sendTaskCompletionNotification(
      {
        providerId: "claude",
        taskId: "claude-wsl1",
        status: "completed",
        elapsedMs: 15_000,
        summary: "tests green",
      },
      {
        platform: "linux",
        env: { WSL_DISTRO_NAME: "Ubuntu", WSLENV: "WT_SESSION" },
        existsSyncFn: () => true,
        spawnFn: spawnFn1,
      }
    );

    expect(spawnFn1).toHaveBeenCalledTimes(1);
    const [file1, args1, opts1] = spawnFn1.mock.calls[0]!;
    expect(file1).toBe("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
    expect(args1[args1.length - 1]).toBe(WINDOWS_TOAST_SCRIPT);
    expect(opts1.env?.GEMINI_USE_NOTIFY_TITLE).toBe("gemini-use: claude");
    expect(opts1.env?.GEMINI_USE_NOTIFY_SUBTITLE).toBe("claude-wsl1 (completed, 15s)");
    expect(opts1.env?.GEMINI_USE_NOTIFY_BODY).toBe("tests green");
    expect(opts1.env?.WSLENV).toBe(
      "WT_SESSION:GEMINI_USE_NOTIFY_TITLE/u:GEMINI_USE_NOTIFY_SUBTITLE/u:GEMINI_USE_NOTIFY_BODY/u"
    );
    child1.listeners.get("exit")!();

    // Falls back to bare powershell.exe if /mnt/c path is absent
    const child2 = createMockChild();
    const spawnFn2 = vi.fn(() => child2);
    sendTaskCompletionNotification(
      { providerId: "claude", taskId: "claude-wsl2", status: "completed", elapsedMs: 1_000 },
      {
        platform: "linux",
        env: { WSL_INTEROP: "/run/WSL/1_interop" },
        existsSyncFn: () => false,
        spawnFn: spawnFn2,
      }
    );
    expect(spawnFn2.mock.calls[0]![0]).toBe("powershell.exe");
    child2.listeners.get("exit")!();
  });

  it("swallows synchronous spawn errors and clears kill timer on async error events", () => {
    vi.useFakeTimers();
    const throwSpawn = vi.fn(() => {
      throw new Error("osascript missing");
    });

    expect(() =>
      sendTaskCompletionNotification(
        { providerId: "codex", taskId: "codex-1", status: "failed", elapsedMs: 1000 },
        { platform: "darwin", env: {}, spawnFn: throwSpawn }
      )
    ).not.toThrow();

    const child = createMockChild();
    const asyncErrSpawn = vi.fn(() => child);
    sendTaskCompletionNotification(
      { providerId: "codex", taskId: "codex-2", status: "completed", elapsedMs: 1000 },
      { platform: "linux", env: { DISPLAY: ":0" }, spawnFn: asyncErrSpawn }
    );
    child.listeners.get("error")!();
    vi.advanceTimersByTime(10_000);
    expect(child.kill).not.toHaveBeenCalled();
  });
});
