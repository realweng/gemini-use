import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertNoControlChars,
  buildDaemonArgs,
  type PlatformServiceAdapter,
  type ServiceInstallOptions,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const LINUX_UNIT_NAME = "gemini-use-daemon.service";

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

function getLinuxUnitPath(): string {
  return path.join(os.homedir(), ".config", "systemd", "user", LINUX_UNIT_NAME);
}

export function buildLinuxSystemdUnit(opts: ServiceInstallOptions): string {
  const progArgs = [opts.nodePath, ...buildDaemonArgs(opts)];

  const execStart = progArgs.map(quoteSystemdArg).join(" ");
  const inheritedPath = opts.pathEnv ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";

  return [
    "[Unit]",
    "Description=gemini-use MCP Streamable HTTP Daemon",
    "After=network-online.target",
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    `Environment="PATH=${escapeSystemdEnvValue(inheritedPath)}"`,
    `Environment="GEMINI_USE_HOST=${escapeSystemdEnvValue(opts.host)}"`,
    `Environment="GEMINI_USE_PORT=${opts.port}"`,
    `Environment="GEMINI_USE_STATE_DIR=${escapeSystemdEnvValue(opts.stateDir)}"`,
    "StandardOutput=journal",
    "StandardError=journal",
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export const linuxServiceAdapter: PlatformServiceAdapter = {
  async install(opts: ServiceInstallOptions): Promise<string> {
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
  },

  async uninstall(): Promise<string> {
    const unitPath = getLinuxUnitPath();
    await execFileAsync("systemctl", ["--user", "disable", "--now", LINUX_UNIT_NAME], {
      timeout: 10_000,
    }).catch(() => {});
    if (fs.existsSync(unitPath)) fs.rmSync(unitPath, { force: true });
    await execFileAsync("systemctl", ["--user", "daemon-reload"], {
      timeout: 10_000,
    }).catch(() => {});
    return `Uninstalled Linux systemd user service "${unitPath}".`;
  },

  async status(): Promise<string> {
    const unitPath = getLinuxUnitPath();
    if (!fs.existsSync(unitPath)) {
      return `Linux systemd user service "${LINUX_UNIT_NAME}": NOT_INSTALLED`;
    }
    try {
      const { stdout } = await execFileAsync(
        "systemctl",
        ["--user", "is-active", LINUX_UNIT_NAME],
        { timeout: 5_000 }
      );
      return `Linux systemd user service "${LINUX_UNIT_NAME}": ${stdout.trim()}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Linux systemd user service "${LINUX_UNIT_NAME}": inactive or systemd --user unavailable (${msg.trim()})`;
    }
  },

  async restart(): Promise<string> {
    await execFileAsync("systemctl", ["--user", "restart", LINUX_UNIT_NAME], {
      timeout: 10_000,
    });
    return `Restarted Linux systemd user service "${LINUX_UNIT_NAME}".`;
  },
};
