import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";

export interface TaskNotificationInput {
  providerId: string;
  taskId: string;
  status: string;
  elapsedMs: number;
  summary?: string;
}

export interface NotificationPayload {
  title: string;
  subtitle: string;
  body: string;
}

export interface NotificationCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  defaultTimeoutMs: number;
}

export interface NotifySpawnOptions {
  stdio: "ignore";
  windowsHide: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface NotifyDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSyncFn?: (filePath: string) => boolean;
  spawnFn?: (
    file: string,
    args: readonly string[],
    options: NotifySpawnOptions
  ) => Pick<ChildProcess, "unref" | "kill" | "once"> | void;
  timeoutMs?: number;
}

const NOTIFY_ENV_KEYS = [
  "GEMINI_USE_NOTIFY_TITLE",
  "GEMINI_USE_NOTIFY_SUBTITLE",
  "GEMINI_USE_NOTIFY_BODY",
] as const;

const POWERSHELL_APP_ID =
  "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

const WSL_POWERSHELL_FALLBACK =
  "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

// Intentionally contains ZERO double quotes (") so Windows CreateProcess -> PowerShell -Command
// argument quoting cannot strip or corrupt the script.
export const WINDOWS_TOAST_SCRIPT = [
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
  "$e = { param($v) [System.Security.SecurityElement]::Escape([string]$v) }",
  "$t = & $e $env:GEMINI_USE_NOTIFY_TITLE",
  "$s = & $e $env:GEMINI_USE_NOTIFY_SUBTITLE",
  "$b = & $e $env:GEMINI_USE_NOTIFY_BODY",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml('<toast><visual><binding template=''ToastGeneric''><text>' + $t + '</text><text>' + $s + '</text><text>' + $b + '</text></binding></visual></toast>')",
  "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml",
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show($toast)`,
].join("; ");

export function sanitizeNotificationText(raw: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  if (maxLen <= 3) return cleaned.slice(0, maxLen);
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

export function escapePangoMarkup(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function isWslEnvironment(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim());
}

export function hasLinuxDesktopSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.DISPLAY?.trim() ||
      env.WAYLAND_DISPLAY?.trim() ||
      env.DBUS_SESSION_BUS_ADDRESS?.trim()
  );
}

export function mergeWslEnv(
  existing: string | undefined,
  additions: readonly string[]
): string {
  const entries = (existing ?? "")
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean);
  const existingNames = new Set(entries.map((e) => e.split("/")[0]));

  for (const entry of additions) {
    const varName = entry.split("/")[0];
    if (!existingNames.has(varName)) {
      entries.push(entry);
      existingNames.add(varName);
    }
  }
  return entries.join(":");
}

export function buildNotificationCommand(
  payload: NotificationPayload,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSyncFn: (filePath: string) => boolean = fs.existsSync
): NotificationCommand | null {
  if (platform === "darwin") {
    return {
      file: "osascript",
      args: [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
        "-e",
        "end run",
        "--",
        payload.body,
        payload.title,
        payload.subtitle,
      ],
      defaultTimeoutMs: 3_000,
    };
  }

  if (platform === "win32" || (platform === "linux" && isWslEnvironment(env))) {
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      GEMINI_USE_NOTIFY_TITLE: payload.title,
      GEMINI_USE_NOTIFY_SUBTITLE: payload.subtitle,
      GEMINI_USE_NOTIFY_BODY: payload.body,
    };
    let psExe = "powershell.exe";
    if (platform === "linux") {
      childEnv.WSLENV = mergeWslEnv(
        env.WSLENV,
        NOTIFY_ENV_KEYS.map((k) => `${k}/u`)
      );
      if (existsSyncFn(WSL_POWERSHELL_FALLBACK)) {
        psExe = WSL_POWERSHELL_FALLBACK;
      }
    }
    return {
      file: psExe,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        WINDOWS_TOAST_SCRIPT,
      ],
      env: childEnv,
      defaultTimeoutMs: 5_000,
    };
  }

  if (platform === "linux" && hasLinuxDesktopSession(env)) {
    const escapedBody = `${escapePangoMarkup(payload.subtitle)}\n${escapePangoMarkup(payload.body)}`;
    return {
      file: "notify-send",
      args: ["-a", "gemini-use", "--", payload.title, escapedBody],
      defaultTimeoutMs: 3_000,
    };
  }

  return null;
}

export function sendDesktopNotification(
  rawPayload: NotificationPayload,
  deps: NotifyDeps = {}
): void {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const existsSyncFn = deps.existsSyncFn ?? fs.existsSync;

  const payload: NotificationPayload = {
    title: sanitizeNotificationText(rawPayload.title, 80),
    subtitle: sanitizeNotificationText(rawPayload.subtitle, 80),
    body: sanitizeNotificationText(rawPayload.body, 200),
  };

  const cmd = buildNotificationCommand(payload, platform, env, existsSyncFn);
  if (!cmd) return;

  const runSpawn =
    deps.spawnFn ??
    ((file, args, options) => spawn(file, [...args], options));
  const timeoutMs = deps.timeoutMs ?? cmd.defaultTimeoutMs;

  try {
    const spawnOpts: NotifySpawnOptions = {
      stdio: "ignore",
      windowsHide: true,
      ...(cmd.env ? { env: cmd.env } : {}),
    };
    const child = runSpawn(cmd.file, cmd.args, spawnOpts);
    if (!child) return;

    if (typeof child.unref === "function") {
      child.unref();
    }

    const killTimer = setTimeout(() => {
      try {
        child.kill?.("SIGKILL");
      } catch {
        // ignore if already exited
      }
    }, timeoutMs);
    killTimer.unref();

    const clearKillTimer = () => clearTimeout(killTimer);
    child.once?.("exit", clearKillTimer);
    child.once?.("error", clearKillTimer);
  } catch {
    // Fire-and-forget: never allow notification failure to disrupt caller
  }
}

export function sendTaskCompletionNotification(
  input: TaskNotificationInput,
  deps: NotifyDeps = {}
): void {
  const elapsedSec = Math.max(0, Math.round(input.elapsedMs / 1000));
  sendDesktopNotification(
    {
      title: `gemini-use: ${input.providerId}`,
      subtitle: `${input.taskId} (${input.status}, ${elapsedSec}s)`,
      body:
        input.summary && input.summary.trim().length > 0
          ? input.summary
          : `Agent task ${input.taskId} ${input.status} in ${elapsedSec}s.`,
    },
    deps
  );
}
