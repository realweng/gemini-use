import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { hardenPermissions } from "./oauth-crypto.js";
import type { RemoteSavedConfig } from "./oauth-types.js";

const execFileAsync = promisify(execFile);

const WIN_TASK_NAME = "GeminiUseDaemon";
const MAC_LABEL = "com.gemini-use.daemon";
const LINUX_UNIT_NAME = "gemini-use-daemon.service";

export function getRemoteConfigPath(stateDir: string): string {
  return path.join(stateDir, "remote.json");
}

export function saveRemoteConfig(stateDir: string, cfg: RemoteSavedConfig): string {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  hardenPermissions(stateDir, true);
  const filePath = getRemoteConfigPath(stateDir);
  fs.writeFileSync(filePath, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
  hardenPermissions(filePath, false);
  return filePath;
}

export function loadRemoteConfig(stateDir: string): RemoteSavedConfig | null {
  const filePath = getRemoteConfigPath(stateDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as RemoteSavedConfig;
  } catch {
    return null;
  }
}

export interface ServiceInstallOptions {
  nodePath: string;
  entryScriptPath: string;
  stateDir: string;
  publicUrl?: string;
  port: number;
  host: string;
  oauth: boolean;
  pathEnv?: string;
}

function assertNoControlChars(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${label}: control characters (CR/LF/NUL) are not allowed.`);
  }
  return value;
}

function escapePsSingle(s: string): string {
  return assertNoControlChars(s, "PowerShell argument").replace(/'/g, "''");
}

function escapeXml(str: string): string {
  return assertNoControlChars(str, "plist value")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeVbsString(str: string): string {
  return assertNoControlChars(str, "VBScript value").replace(/"/g, '""');
}

function escapeSystemdEnvValue(str: string): string {
  return assertNoControlChars(str, "systemd environment value")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%");
}

function quoteSystemdArg(arg: string): string {
  const clean = assertNoControlChars(arg, "systemd ExecStart arg").replace(/%/g, "%%");
  return /[\s"\\]/.test(clean) ? `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : clean;
}

export function buildLinuxSystemdUnit(opts: ServiceInstallOptions): string {
  const progArgs = [opts.nodePath, opts.entryScriptPath, "--daemon"];
  if (opts.oauth) progArgs.push("--oauth");
  if (opts.publicUrl) progArgs.push("--public-url", opts.publicUrl);

  const execStart = progArgs.map(quoteSystemdArg).join(" ");
  const inheritedPath = opts.pathEnv ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";

  return [
    "[Unit]",
    "Description=gemini-use MCP Streamable HTTP Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    `Environment="PATH=${escapeSystemdEnvValue(inheritedPath)}"`,
    `Environment="GEMINI_USE_HOST=${escapeSystemdEnvValue(opts.host)}"`,
    `Environment="GEMINI_USE_PORT=${opts.port}"`,
    `Environment="GEMINI_USE_STATE_DIR=${escapeSystemdEnvValue(opts.stateDir)}"`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function getLinuxUnitPath(): string {
  return path.join(os.homedir(), ".config", "systemd", "user", LINUX_UNIT_NAME);
}

export async function installAutoStartService(opts: ServiceInstallOptions): Promise<string> {
  if (process.platform === "win32") {
    return installWindowsScheduledTask(opts);
  }
  if (process.platform === "darwin") {
    return installMacLaunchAgent(opts);
  }
  if (process.platform === "linux") {
    return installLinuxSystemdService(opts);
  }
  throw new Error(
    `Automatic service installation is not supported on platform "${process.platform}".`
  );
}

export async function uninstallAutoStartService(stateDir: string): Promise<string> {
  if (process.platform === "win32") {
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
  }

  if (process.platform === "darwin") {
    const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFileAsync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
      timeout: 10_000,
    }).catch(() => {});
    if (fs.existsSync(plistPath)) fs.rmSync(plistPath, { force: true });
    return `Uninstalled macOS LaunchAgent "${plistPath}".`;
  }

  if (process.platform === "linux") {
    const unitPath = getLinuxUnitPath();
    await execFileAsync("systemctl", ["--user", "disable", "--now", LINUX_UNIT_NAME], {
      timeout: 10_000,
    }).catch(() => {});
    if (fs.existsSync(unitPath)) fs.rmSync(unitPath, { force: true });
    await execFileAsync("systemctl", ["--user", "daemon-reload"], {
      timeout: 10_000,
    }).catch(() => {});
    return `Uninstalled Linux systemd user service "${unitPath}".`;
  }

  return "No platform-managed service to uninstall on this OS.";
}

export async function getAutoStartServiceStatus(): Promise<string> {
  if (process.platform === "win32") {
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
  }

  if (process.platform === "darwin") {
    const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
    if (!fs.existsSync(plistPath)) {
      return `macOS LaunchAgent "${MAC_LABEL}": NOT_INSTALLED`;
    }
    try {
      const { stdout } = await execFileAsync("launchctl", ["list", MAC_LABEL], {
        timeout: 5_000,
      });
      return `macOS LaunchAgent "${MAC_LABEL}": LOADED\n${stdout.trim()}`;
    } catch {
      return `macOS LaunchAgent "${MAC_LABEL}": INSTALLED (not loaded)`;
    }
  }

  if (process.platform === "linux") {
    const unitPath = getLinuxUnitPath();
    if (!fs.existsSync(unitPath)) {
      return `Linux systemd user service "${LINUX_UNIT_NAME}": NOT_INSTALLED`;
    }
    try {
      const { stdout } = await execFileAsync("systemctl", ["--user", "is-active", LINUX_UNIT_NAME], {
        timeout: 5_000,
      });
      return `Linux systemd user service "${LINUX_UNIT_NAME}": ${stdout.trim()}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Linux systemd user service "${LINUX_UNIT_NAME}": inactive or systemd --user unavailable (${msg.trim()})`;
    }
  }

  return "Service status inspection is not supported on this OS.";
}

export async function restartAutoStartService(): Promise<string> {
  if (process.platform === "win32") {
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
  }

  if (process.platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFileAsync("launchctl", ["kickstart", "-k", `gui/${uid}/${MAC_LABEL}`], {
      timeout: 10_000,
    });
    return `Restarted macOS LaunchAgent "${MAC_LABEL}".`;
  }

  if (process.platform === "linux") {
    await execFileAsync("systemctl", ["--user", "restart", LINUX_UNIT_NAME], {
      timeout: 10_000,
    });
    return `Restarted Linux systemd user service "${LINUX_UNIT_NAME}".`;
  }

  return "Service restart is not supported on this OS.";
}

async function installLinuxSystemdService(opts: ServiceInstallOptions): Promise<string> {
  const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
  fs.mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  const unitPath = path.join(unitDir, LINUX_UNIT_NAME);
  const unitContent = buildLinuxSystemdUnit(opts);
  fs.writeFileSync(unitPath, unitContent, { encoding: "utf8", mode: 0o600 });

  try {
    await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 10_000 });
    await execFileAsync("systemctl", ["--user", "enable", "--now", LINUX_UNIT_NAME], {
      timeout: 10_000,
    });
    return `Installed and started Linux systemd user service "${unitPath}". (Tip: on headless Linux/WSL2, run \`sudo loginctl enable-linger $USER\` to keep it running without an active login shell.)`;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return [
      `Wrote systemd unit to "${unitPath}", but \`systemctl --user\` is unavailable (${detail.trim()}).`,
      "If you are in WSL2, enable systemd by adding `[boot]\\nsystemd=true` to `/etc/wsl.conf`, then run `wsl --shutdown` in Windows PowerShell and re-run `gemini-use service install`.",
      `Alternatively, start the daemon manually in background: nohup ${opts.nodePath} ${opts.entryScriptPath} --daemon${opts.oauth ? " --oauth" : ""} >/tmp/gemini-use-daemon.log 2>&1 &`,
    ].join("\n");
  }
}

export function buildWindowsLaunchVbs(opts: ServiceInstallOptions): string {
  const args = [opts.entryScriptPath, "--daemon"];
  if (opts.oauth) args.push("--oauth");
  if (opts.publicUrl) args.push("--public-url", opts.publicUrl);

  // Use a small VBScript wrapper so Task Scheduler launches node.exe with window style 0 (zero console flash)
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

export function buildMacLaunchAgentPlist(opts: ServiceInstallOptions, logPath: string): string {
  const progArgs = [opts.nodePath, opts.entryScriptPath, "--daemon"];
  if (opts.oauth) progArgs.push("--oauth");
  if (opts.publicUrl) progArgs.push("--public-url", opts.publicUrl);

  const inheritedPath =
    opts.pathEnv ?? process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const xmlArgs = progArgs.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${xmlArgs}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(inheritedPath)}</string>
    <key>GEMINI_USE_HOST</key>
    <string>${escapeXml(opts.host)}</string>
    <key>GEMINI_USE_PORT</key>
    <string>${opts.port}</string>
    <key>GEMINI_USE_STATE_DIR</key>
    <string>${escapeXml(opts.stateDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
}

async function installWindowsScheduledTask(opts: ServiceInstallOptions): Promise<string> {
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
}

async function installMacLaunchAgent(opts: ServiceInstallOptions): Promise<string> {
  const agentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const plistPath = path.join(agentsDir, `${MAC_LABEL}.plist`);
  const logPath = path.join(opts.stateDir, "daemon-service.log");

  const plist = buildMacLaunchAgentPlist(opts, logPath);

  fs.writeFileSync(plistPath, plist, "utf8");
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  await execFileAsync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
    timeout: 10_000,
  }).catch(() => {});
  await execFileAsync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], {
    timeout: 10_000,
  });

  return `Installed and started macOS LaunchAgent "${plistPath}".`;
}
