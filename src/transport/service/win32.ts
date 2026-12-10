import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { hardenPermissions } from "../oauth-crypto.js";
import {
  assertNoControlChars,
  buildDaemonArgs,
  type PlatformServiceAdapter,
  type ServiceInstallOptions,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const WIN_TASK_NAME = "GeminiUseDaemon";

function escapePsSingle(s: string): string {
  return assertNoControlChars(s, "PowerShell argument").replace(/'/g, "''");
}

function escapeVbsString(str: string): string {
  return assertNoControlChars(str, "VBScript value").replace(/"/g, '""');
}

export function buildWindowsLaunchVbs(opts: ServiceInstallOptions): string {
  const args = buildDaemonArgs(opts);

  const quotedArgs = args.map((a) => `""${escapeVbsString(a)}""`).join(" ");
  const cmdLine = `""${escapeVbsString(opts.nodePath)}"" ${quotedArgs}`;
  return [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Environment("Process")("GEMINI_USE_HOST") = "${escapeVbsString(opts.host)}"`,
    `shell.Environment("Process")("GEMINI_USE_PORT") = "${opts.port}"`,
    `shell.Environment("Process")("GEMINI_USE_STATE_DIR") = "${escapeVbsString(opts.stateDir)}"`,
    `shell.Run "${cmdLine}", 0, False`,
    "",
  ].join("\r\n");
}

export const win32ServiceAdapter: PlatformServiceAdapter = {
  async install(opts: ServiceInstallOptions): Promise<string> {
    fs.mkdirSync(opts.stateDir, { recursive: true });
    hardenPermissions(opts.stateDir, true);

    const vbsPath = path.join(opts.stateDir, "launch-daemon.vbs");
    const vbsContent = buildWindowsLaunchVbs(opts);
    fs.writeFileSync(vbsPath, vbsContent, "utf8");
    hardenPermissions(vbsPath, false);

    const ps = `
      $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"${escapePsSingle(vbsPath)}"'
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
      Register-ScheduledTask -TaskName '${WIN_TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
      Start-ScheduledTask -TaskName '${WIN_TASK_NAME}'
    `;

    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      windowsHide: true,
      timeout: 20_000,
    });

    return `Installed and started Windows Scheduled Task "${WIN_TASK_NAME}" (headless at logon via ${vbsPath}).`;
  },

  async uninstall(stateDir: string): Promise<string> {
    const ps = `
      if (Get-ScheduledTask -TaskName '${WIN_TASK_NAME}' -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName '${WIN_TASK_NAME}' -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName '${WIN_TASK_NAME}' -Confirm:$false
      }
    `;
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      windowsHide: true,
      timeout: 15_000,
    });
    const vbsPath = path.join(stateDir, "launch-daemon.vbs");
    if (fs.existsSync(vbsPath)) fs.rmSync(vbsPath, { force: true });
    return `Uninstalled Windows Scheduled Task "${WIN_TASK_NAME}".`;
  },

  async status(): Promise<string> {
    const ps = `
      $t = Get-ScheduledTask -TaskName '${WIN_TASK_NAME}' -ErrorAction SilentlyContinue
      if (-not $t) { Write-Output 'NOT_INSTALLED' } else { Write-Output ($t.State.ToString()) }
    `;
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", ps],
      { windowsHide: true, timeout: 10_000 }
    );
    return `Windows Scheduled Task "${WIN_TASK_NAME}": ${stdout.trim()}`;
  },

  async restart(): Promise<string> {
    const ps = `
      Stop-ScheduledTask -TaskName '${WIN_TASK_NAME}' -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 500
      Start-ScheduledTask -TaskName '${WIN_TASK_NAME}'
    `;
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      windowsHide: true,
      timeout: 15_000,
    });
    return `Restarted Windows Scheduled Task "${WIN_TASK_NAME}".`;
  },
};
