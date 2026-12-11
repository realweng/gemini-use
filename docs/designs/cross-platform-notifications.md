# Cross-Platform Desktop Notifications for Background Agent Tasks

*   **Author:** realweng
*   **Status:** Implemented
*   **Date:** 2026-12-10

--------------------------------------------------------------------------------

## Overview

`gemini-use` currently supports desktop completion notifications for unwatched background agent tasks (`runtime.notifyOnComplete: true`) on macOS only via `osascript`. On Windows, WSL2, and Linux, `sendTaskCompletionNotification` immediately returns as a no-op.

This design extends `src/runtime/notify.ts` to support native desktop notifications across **macOS**, **Linux** (X11/Wayland/D-Bus), **Windows**, and **WSL2** with zero external npm dependencies, strict injection immunity, and fire-and-forget process lifecycle safety.

## The Problem

`gemini-use` is explicitly designed as a cross-platform local MCP runtime (macOS, Linux, Windows, and WSL2). When `runtime.notifyOnComplete` is enabled:

1.  **Platform gap**: `src/runtime/notify.ts` hardcodes `if (platform !== "darwin") return;`, leaving Windows, WSL2, and Linux users without completion notifications.
2.  **Headless Linux hazard**: Spawning `notify-send` unconditionally on headless Linux servers or containers (without `DISPLAY`, `WAYLAND_DISPLAY`, or `DBUS_SESSION_BUS_ADDRESS`) wastes subprocesses and risks D-Bus hangs or unhandled `ENOENT` errors.
3.  **Injection & escaping risks**: Agent task summaries contain arbitrary LLM/tool output (quotes, newlines, `$()`, XML tags, PowerShell syntax, leading `-` flags). Any string interpolation into AppleScript, PowerShell, or shell commands introduces command/script injection vulnerabilities.
4.  **WSL2 environment isolation**: On WSL2 (`process.platform === "linux"`), Linux GUI notification daemons are typically absent while the Windows host desktop is active. Invoking `powershell.exe` from WSL2 does not automatically forward Linux environment variables unless explicitly declared in `WSLENV`.

## Goals

*   Support native desktop notifications on four environments: **macOS** (`osascript`), **Linux** (`notify-send`), **Windows** (`powershell.exe` WinRT Toast), and **WSL2** (`powershell.exe` via `WSLENV` bridging).
*   Maintain **zero external npm dependencies** (no `node-notifier` or native binary addons).
*   Guarantee **strict injection safety**: never interpolate dynamic task metadata (`providerId`, `taskId`, `status`, `summary`) into script source code or shell command strings.
*   Guarantee **zero daemon disruption**: fire-and-forget execution (`stdio: "ignore"`, `unref()`, bounded kill timeout, and synchronous + asynchronous `error` event handling so missing binaries like `notify-send` never crash the daemon).
*   Keep `sendTaskCompletionNotification` fully deterministic and unit-testable via dependency injection (`platform`, `env`, `spawnFn`, `timeoutMs`).

## Non-Goals

*   Interactive notification actions (click-to-focus, reply buttons, or custom icons/sounds).
*   Custom Windows Start Menu shortcut / AppUserModelID registration (uses the built-in Windows PowerShell AUMID).
*   Fallback to terminal bells, email, or webhook notifications.
*   Changing `TaskManager` trigger/suppression semantics (already covered: fires only for unwatched, non-cancelled async tasks when `runtime.notifyOnComplete === true`).

## Critical User Journeys (CUJs)

### CUJ 1: Unwatched Background Agent Completion on Windows

*   **Given**: `gemini-use` daemon runs on Windows (`win32`) with `runtime.notifyOnComplete: true`.
*   **When**: An async `agent_run` task finishes with no active `agent_status(wait_ms)` waiters and was not cancelled.
*   **Then**: `gemini-use` spawns `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden` passing sanitized title/subtitle/body via environment variables, XML-escapes them in-process, and displays a Windows Toast notification in Action Center without flashing a console window or blocking the daemon.

### CUJ 2: Unwatched Background Agent Completion on Linux Desktop vs. Headless Linux

*   **Given**: `gemini-use` daemon runs on Linux (`linux`, non-WSL2) with `runtime.notifyOnComplete: true`.
*   **When**: An unwatched async task completes.
*   **Then**:
    *   If `DISPLAY`, `WAYLAND_DISPLAY`, or `DBUS_SESSION_BUS_ADDRESS` is present, `gemini-use` spawns `notify-send -a gemini-use -- <title> <subtitle + body>`. If `notify-send` is not installed (`ENOENT`), the error event is swallowed silently.
    *   If none of those session variables are present (headless server/container), `gemini-use` skips spawning entirely.

### CUJ 3: Unwatched Background Agent Completion on WSL2

*   **Given**: `gemini-use` daemon runs inside WSL2 (`linux` with `WSL_DISTRO_NAME` or `WSL_INTEROP` set) with `runtime.notifyOnComplete: true`.
*   **When**: An unwatched async task completes.
*   **Then**: `gemini-use` bridges `GEMINI_USE_NOTIFY_TITLE`, `GEMINI_USE_NOTIFY_SUBTITLE`, and `GEMINI_USE_NOTIFY_BODY` via `WSLENV` (preserving any existing `WSLENV` entries) and invokes `powershell.exe` to display a native Windows Toast notification on the host desktop.

### CUJ 4: Malicious or Unstructured Agent Summary Text

*   **Given**: A completed task produces a summary containing quotes, `$()`, backticks, XML tags (`</text><audio .../>`), control characters, or leading dashes (`--urgency=critical`).
*   **When**: `sendTaskCompletionNotification` executes on any supported platform.
*   **Then**: Control characters are stripped and truncated by `sanitizeNotificationText`; dynamic text is isolated via `argv` (`osascript` / `notify-send` after `--`) or environment variables + `.NET SecurityElement.Escape` (`powershell.exe`), ensuring zero script or flag injection.

## Technical Plan (Architecture)

### Platform Dispatch Flow

```text
sendTaskCompletionNotification(input, deps)
  │
  ├─► sanitizeNotificationText -> { title (≤80), subtitle (≤80), body (≤200) }
  │
  ├─► buildNotificationCommand(payload, platform, env)
  │     ├─ platform === "darwin"
  │     │    └─ osascript -e 'on run argv' ... -- <body> <title> <subtitle>
  │     │       (timeout: 3000 ms)
  │     │
  │     ├─ platform === "win32"
  │     │    └─ powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command <STATIC_TOAST_SCRIPT>
  │     │       env: { ...env, GEMINI_USE_NOTIFY_TITLE, GEMINI_USE_NOTIFY_SUBTITLE, GEMINI_USE_NOTIFY_BODY }
  │     │       (timeout: 5000 ms)
  │     │
  │     ├─ platform === "linux" && isWslEnvironment(env)
  │     │    └─ powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command <STATIC_TOAST_SCRIPT>
  │     │       env: { ...env, GEMINI_USE_NOTIFY_*, WSLENV: mergeWslEnv(env.WSLENV, ...) }
  │     │       (timeout: 5000 ms)
  │     │
  │     ├─ platform === "linux" && hasLinuxDesktopSession(env)
  │     │    └─ notify-send -a gemini-use -- <title> "<subtitle>\n<body>"
  │     │       (timeout: 3000 ms)
  │     │
  │     └─ otherwise (headless linux / unsupported platform)
  │          └─ return null (no-op)
  │
  └─► spawn(cmd.file, cmd.args, { stdio: "ignore", windowsHide: true, env: cmd.env })
        ├─ child.once("error", clearKillTimer)  // prevents uncaught ENOENT crash
        ├─ child.once("exit", clearKillTimer)
        ├─ child.unref()
        └─ setTimeout(() => child.kill("SIGKILL"), timeoutMs).unref()
```

### Key Design Details

1.  **Pure Command Builder (`buildNotificationCommand`)**:
    Extract command construction into an exported pure function `buildNotificationCommand(payload, platform, env)` returning `{ file: string; args: string[]; env?: NodeJS.ProcessEnv; defaultTimeoutMs: number } | null`. This separates platform routing logic from subprocess spawning and makes all four platforms trivially unit-testable.
2.  **Windows / WSL2 Static PowerShell Toast Script**:
    Use a fixed, constant PowerShell script with zero string interpolation:
    ```powershell
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
    $e = { param($v) [System.Security.SecurityElement]::Escape([string]$v) }
    $t = & $e $env:GEMINI_USE_NOTIFY_TITLE
    $s = & $e $env:GEMINI_USE_NOTIFY_SUBTITLE
    $b = & $e $env:GEMINI_USE_NOTIFY_BODY
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$s</text><text>$b</text></binding></visual></toast>")
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
    ```
    *   `[System.Security.SecurityElement]::Escape(...)` neutralizes `<`, `>`, `&`, `"`, `'` before XML parsing.
    *   `timeoutMs` defaults to `5_000` ms when invoking `powershell.exe` (cold start is ~0.5–2s) vs. `3_000` ms on macOS/Linux.
3.  **WSL2 `WSLENV` Merging**:
    Detect WSL via `Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP)`. Append `GEMINI_USE_NOTIFY_TITLE/u:GEMINI_USE_NOTIFY_SUBTITLE/u:GEMINI_USE_NOTIFY_BODY/u` to any existing `env.WSLENV` (deduplicating or joining with `:`). The `/u` flag ensures WSL-to-Win32 unidirectional propagation.
4.  **Linux Desktop Detection**:
    `hasLinuxDesktopSession(env)` returns `true` iff at least one of `DISPLAY`, `WAYLAND_DISPLAY`, or `DBUS_SESSION_BUS_ADDRESS` is a non-empty string.
    `notify-send` is invoked with `["-a", "gemini-use", "--", title, `${subtitle}\n${body}`]` (`--` prevents leading `-` in `title` from being parsed as CLI flags).
5.  **`NotifyDeps` Interface Extension**:
    Extend `NotifyDeps` with `env?: NodeJS.ProcessEnv` and update `spawnFn` options type to `{ stdio: "ignore"; windowsHide: boolean; env?: NodeJS.ProcessEnv }`. Existing callers remain 100% backward compatible.

## Alternatives Considered

### Alternative A: Adopt `node-notifier` npm Package

*   **Pros**: Cross-platform wrapper out of the box; bundles `SnoreToast.exe` on Windows for custom icons.
*   **Cons**: Adds a transitive dependency tree with prebuilt native binaries (`terminal-notifier`, `SnoreToast`), increases install/audit surface, and has had historical CVE / argument-escaping issues.
*   **Reason for Rejection**: Rejected by author — `gemini-use` intentionally keeps minimal dependencies (`@modelcontextprotocol/sdk`, `yaml`, `zod`) and strict OS-primitive security control.

### Alternative B: Windows `System.Windows.Forms.NotifyIcon` Balloon Tip

*   **Pros**: Works on legacy Windows 7/8 without WinRT.
*   **Cons**: Requires keeping the PowerShell process alive for several seconds for the balloon to stay visible, leaves ghost tray icons if killed early, and is deprecated in Windows 10/11.
*   **Reason for Rejection**: Rejected by author — WinRT `ToastNotificationManager` is native on Windows 10/11 (all supported Node 22+ Windows targets) and exits immediately after posting to Action Center.

### Alternative C: Pass Dynamic Text via Base64 `-EncodedCommand` on Windows

*   **Pros**: Avoids `WSLENV` handling on WSL2.
*   **Cons**: Still requires constructing PowerShell source code dynamically (string escaping inside the encoded script) and exposes task text in process command-line listings (`ps` / Process Explorer).
*   **Reason for Rejection**: Rejected by author — passing a static script with environment variables keeps dynamic data out of code and command-line arguments.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy**:
    *   Zero `shell: true` invocations; all spawns use direct `execFile`-equivalent `spawn(file, args)`.
    *   Dynamic task data never enters script source code (`osascript` uses `--` + `argv`; `notify-send` uses `--` + `argv`; `powershell.exe` uses env vars + `SecurityElement.Escape`).
    *   Task summary is truncated to 200 chars and stripped of control characters (`\x00-\x1f`, `\x7f`) before crossing OS boundaries.
*   **Reliability & Latency**:
    *   `child.once("error", ...)` is attached unconditionally to prevent unhandled `ENOENT` crashes when `notify-send` or `powershell.exe` is unavailable.
    *   `child.unref()` and `killTimer.unref()` guarantee zero impact on daemon exit or event loop latency.
*   **Backward Compatibility**:
    *   `runtime.notifyOnComplete` remains opt-in (`default: false`).
    *   macOS behavior and existing `NotifyDeps` callers remain unchanged.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `src/runtime/notify.ts` (Modify)

*   **Type / Scope**: TypeScript runtime module
*   **Proposed Changes**:
    *   Extend `NotifyDeps` with `env?: NodeJS.ProcessEnv` and optional `env` in `spawnFn` options.
    *   Add `WINDOWS_TOAST_SCRIPT` constant and helper functions `isWslEnvironment(env)`, `hasLinuxDesktopSession(env)`, `mergeWslEnv(existing, additions)`, and exported `buildNotificationCommand(payload, platform, env)`.
    *   Update `sendTaskCompletionNotification` to dispatch via `buildNotificationCommand`, pass `env` when present, use platform-appropriate default timeout (`5_000` ms for PowerShell, `3_000` ms for `osascript`/`notify-send`), and preserve `unref` + `SIGKILL` cleanup + error swallowing.

#### 2. `tests/runtime/notify.test.ts` (Modify)

*   **Type / Scope**: Vitest unit test suite
*   **Proposed Changes**:
    *   Keep existing macOS `osascript` argv injection and sanitization tests.
    *   Add Linux desktop tests (`DISPLAY`, `WAYLAND_DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`) verifying `notify-send -a gemini-use -- <title> <subtitle\nbody>` and flag-injection safety (e.g. title starting with `-`).
    *   Add Linux headless test verifying no-op when desktop session env vars are absent.
    *   Add Windows (`win32`) test verifying `powershell.exe` flags, static script with no interpolated payload, `GEMINI_USE_NOTIFY_*` env vars, and `5_000` ms default timeout.
    *   Add WSL2 (`linux` + `WSL_DISTRO_NAME` / `WSL_INTEROP`) test verifying `powershell.exe` dispatch and `WSLENV` merging (both empty and pre-existing `WSLENV`).
    *   Add unsupported platform (`freebsd`) no-op test and async `error` event safety test.

#### 3. `config.example.yaml` (Modify)

*   **Type / Scope**: Configuration template
*   **Proposed Changes**:
    *   Update `notifyOnComplete` comment from `# macOS desktop notification...` to `# Desktop notification (macOS / Linux / Windows / WSL2) when an unwatched background agent task finishes`.

### Verification Plan

*   **Compilation/Build**: `npm run typecheck && npm run build`
*   **Unit Tests**: `npx vitest run tests/runtime/notify.test.ts tests/runtime/task-manager-wait.test.ts`
*   **Full Regression**: `npm test`
*   **Manual Verification**: Verify macOS notification continues to work via live unwatched `agent_run(async: true)` if desired (already confirmed on macOS; Linux/Windows/WSL2 verified via unit tests covering exact command, args, env, and `WSLENV` payloads).

--------------------------------------------------------------------------------

*Drafted with EGM*
