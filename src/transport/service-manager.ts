import fs from "node:fs";
import path from "node:path";
import { hardenPermissions } from "./oauth-crypto.js";
import type { RemoteSavedConfig } from "./oauth-types.js";
import {
  buildMacLaunchAgentPlist,
  buildMacLaunchWrapperScript,
  darwinServiceAdapter,
  getMacLaunchWrapperPath,
} from "./service/darwin.js";
import { buildLinuxSystemdUnit, linuxServiceAdapter } from "./service/linux.js";
import type { PlatformServiceAdapter, ServiceInstallOptions } from "./service/types.js";
import { buildWindowsLaunchVbs, win32ServiceAdapter } from "./service/win32.js";

export type { PlatformServiceAdapter, ServiceInstallOptions };
export {
  buildLinuxSystemdUnit,
  buildMacLaunchAgentPlist,
  buildMacLaunchWrapperScript,
  buildWindowsLaunchVbs,
  getMacLaunchWrapperPath,
};

export function getRemoteConfigPath(stateDir: string): string {
  return path.join(stateDir, "remote.json");
}

export function saveRemoteConfig(stateDir: string, cfg: RemoteSavedConfig): string {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  hardenPermissions(stateDir, true);
  const filePath = getRemoteConfigPath(stateDir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
  hardenPermissions(tmpPath, false);
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

function isTrustedPosixFile(filePath: string, allowRootOwner: boolean): boolean {
  if (process.platform === "win32") return true;
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if ((stat.mode & 0o022) !== 0) return false;
    if (uid !== -1 && stat.uid !== uid && !(allowRootOwner && stat.uid === 0)) return false;
    return true;
  } catch {
    return false;
  }
}

export function loadRemoteConfig(stateDir: string): RemoteSavedConfig | null {
  const filePath = getRemoteConfigPath(stateDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : -1;
      const dirStat = fs.statSync(stateDir);
      const dirSafe =
        (dirStat.mode & 0o022) === 0 && (uid === -1 || dirStat.uid === uid || dirStat.uid === 0);
      const fileStat = fs.lstatSync(filePath);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        console.error(
          `[gemini-use] Warning: refusing to load non-regular or symlinked remote config: ${filePath}`
        );
        return null;
      }
      const fileSafe =
        (fileStat.mode & 0o022) === 0 && (uid === -1 || fileStat.uid === uid);
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as RemoteSavedConfig;
      if (parsed.tailscaleBin) {
        const binSafe =
          dirSafe &&
          fileSafe &&
          path.isAbsolute(parsed.tailscaleBin) &&
          isTrustedPosixFile(parsed.tailscaleBin, true);
        if (!binSafe) {
          console.error(
            `[gemini-use] Warning: ignoring untrusted tailscaleBin in ${filePath} (permissions/ownership check failed).`
          );
          delete parsed.tailscaleBin;
        }
      }
      return parsed;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as RemoteSavedConfig;
  } catch {
    return null;
  }
}

export function removeRemoteConfig(stateDir: string): boolean {
  const filePath = getRemoteConfigPath(stateDir);
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath, { force: true });
  return true;
}

function getPlatformAdapter(): PlatformServiceAdapter | null {
  if (process.platform === "win32") return win32ServiceAdapter;
  if (process.platform === "darwin") return darwinServiceAdapter;
  if (process.platform === "linux") return linuxServiceAdapter;
  return null;
}

export async function installAutoStartService(opts: ServiceInstallOptions): Promise<string> {
  const adapter = getPlatformAdapter();
  if (!adapter) {
    throw new Error(
      `Automatic service installation is not supported on platform "${process.platform}".`
    );
  }
  return adapter.install(opts);
}

export async function uninstallAutoStartService(stateDir: string): Promise<string> {
  const adapter = getPlatformAdapter();
  if (!adapter) {
    return "No platform-managed service to uninstall on this OS.";
  }
  return adapter.uninstall(stateDir);
}

export async function getAutoStartServiceStatus(): Promise<string> {
  const adapter = getPlatformAdapter();
  if (!adapter) {
    return "Service status inspection is not supported on this OS.";
  }
  return adapter.status();
}

export async function restartAutoStartService(): Promise<string> {
  const adapter = getPlatformAdapter();
  if (!adapter) {
    return "Service restart is not supported on this OS.";
  }
  return adapter.restart();
}
