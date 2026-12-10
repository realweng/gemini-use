import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { hardenPermissions } from "../oauth-crypto.js";
import {
  assertNoControlChars,
  buildDaemonArgs,
  escapePosixSingleQuote,
  type PlatformServiceAdapter,
  type ServiceInstallOptions,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const MAC_LABEL = "com.gemini-use.daemon";
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

const STABLE_NODE_SYMLINKS = new Set([
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "/opt/homebrew/opt/node/bin/node",
  "/usr/local/opt/node/bin/node",
  "/usr/bin/node",
]);

function escapeXml(str: string): string {
  return assertNoControlChars(str, "plist value")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function resolvePersistentNodePath(rawNodePath: string): string {
  if (rawNodePath.includes("fnm_multishells")) {
    return "";
  }
  if (STABLE_NODE_SYMLINKS.has(rawNodePath)) {
    return rawNodePath;
  }
  try {
    const real = fs.realpathSync(rawNodePath);
    if (real.includes("fnm_multishells")) {
      return "";
    }
    return real;
  } catch {
    return rawNodePath;
  }
}

export function getMacLaunchWrapperPath(stateDir: string): string {
  return path.join(stateDir, "launch-daemon.sh");
}

export function buildMacLaunchWrapperScript(opts: ServiceInstallOptions, logPath: string): string {
  const bakedHome = os.homedir();
  const primaryNode = resolvePersistentNodePath(opts.nodePath);
  const daemonArgs = buildDaemonArgs(opts);
  const escapedArgs = daemonArgs.map(escapePosixSingleQuote).join(" ");

  return `#!/bin/sh
set -eu
umask 077

HOME="\${HOME:-${escapePosixSingleQuote(bakedHome)}}"
export HOME
export GEMINI_USE_HOST=${escapePosixSingleQuote(opts.host)}
export GEMINI_USE_PORT=${escapePosixSingleQuote(String(opts.port))}
export GEMINI_USE_STATE_DIR=${escapePosixSingleQuote(opts.stateDir)}
unset GEMINI_USE_SKIP_FUNNEL_CHECK || true
LOG=${escapePosixSingleQuote(logPath)}

# Refuse to follow symlinked log paths
if [ -L "$LOG" ]; then
  echo "[gemini-use] Fatal: log path is a symlink: $LOG" >&2
  exit 78
fi

# Rotate daemon log if regular file exceeds 5 MB before redirecting FD 1/2
if [ -f "$LOG" ]; then
  LOG_SIZE="$(wc -c < "$LOG" 2>/dev/null | tr -d ' ' || echo 0)"
  if [ "$LOG_SIZE" -ge ${MAX_LOG_BYTES} ] 2>/dev/null; then
    mv -f "$LOG" "$LOG.1" 2>/dev/null || true
  fi
fi

exec >>"$LOG" 2>&1

score_node() {
  bin="$1"
  [ -x "$bin" ] && [ -f "$bin" ] || return 1
  ver="$("$bin" -v 2>/dev/null || true)"
  case "$ver" in
    v*) ver="\${ver#v}" ;;
    *) return 1 ;;
  esac
  ver="\${ver%%-*}"
  old_ifs="\${IFS-}"
  set -f
  IFS=.
  set -- $ver
  set +f
  if [ -n "$old_ifs" ]; then IFS="$old_ifs"; else unset IFS; fi
  maj="\${1:-0}"
  min="\${2:-0}"
  pat="\${3:-0}"
  case "$maj$min$pat" in
    *[!0-9]*|"") return 1 ;;
  esac
  score=$((maj * 1000000 + min * 1000 + pat))
  if [ "$score" -ge 22013000 ]; then
    echo "$score"
    return 0
  fi
  return 1
}

BEST_BIN=""
BEST_SCORE=0

try_candidate() {
  cand="$1"
  if s="$(score_node "$cand")"; then
    if [ "$s" -gt "$BEST_SCORE" ]; then
      BEST_SCORE="$s"
      BEST_BIN="$cand"
    fi
  fi
}

# 1. Primary persistent install-time node
PRIMARY_NODE=${escapePosixSingleQuote(primaryNode)}
if [ -n "$PRIMARY_NODE" ]; then
  try_candidate "$PRIMARY_NODE" || true
fi

# 2. Standard macOS Homebrew / system locations
if [ -z "$BEST_BIN" ]; then
  for cand in /opt/homebrew/bin/node /usr/local/bin/node /opt/homebrew/opt/node/bin/node /usr/bin/node; do
    if [ -x "$cand" ]; then
      try_candidate "$cand" || true
    fi
  done
fi

# 3. Version managers (nvm, fnm macOS & XDG, Volta real binaries)
if [ -z "$BEST_BIN" ]; then
  for cand in \\
    "$HOME"/.nvm/versions/node/v*/bin/node \\
    "$HOME/Library/Application Support/fnm/node-versions"/v*/installation/bin/node \\
    "$HOME"/.local/share/fnm/node-versions/v*/installation/bin/node \\
    "$HOME"/.volta/tools/image/node/*/bin/node
  do
    if [ -x "$cand" ]; then
      try_candidate "$cand" || true
    fi
  done
fi

if [ -z "$BEST_BIN" ]; then
  echo "[gemini-use] Fatal: no Node.js >= 22.13.0 binary found." >&2
  exit 78
fi

exec "$BEST_BIN" ${escapedArgs}
`;
}

export function buildMacLaunchAgentPlist(
  opts: ServiceInstallOptions,
  logPath?: string,
  wrapperScriptPath?: string
): string {
  const inheritedPath =
    opts.pathEnv ??
    process.env.PATH ??
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

  const progArgs = wrapperScriptPath
    ? ["/bin/sh", wrapperScriptPath]
    : [opts.nodePath, ...buildDaemonArgs(opts)];

  const xmlArgs = progArgs.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  const effectiveStdLog = wrapperScriptPath ? "/dev/null" : (logPath ?? "/dev/null");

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
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(effectiveStdLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(effectiveStdLog)}</string>
</dict>
</plist>
`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeFileAtomic(targetPath: string, content: string, mode: number): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, targetPath);
}

async function waitForBootoutComplete(uid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await execFileAsync("launchctl", ["print", `gui/${uid}/${MAC_LABEL}`], {
        timeout: 2_000,
      });
      await sleep(200);
    } catch {
      return;
    }
  }
}

async function bootstrapWithRetry(uid: number, plistPath: string): Promise<void> {
  const delays = [250, 500, 1000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      await execFileAsync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], {
        timeout: 10_000,
      });
      return;
    } catch (err) {
      lastErr = err;
      const e = err as { code?: number | string; stderr?: string; message?: string };
      const combined = `${e.code ?? ""} ${e.stderr ?? ""} ${e.message ?? ""}`;
      const isTransient =
        e.code === 5 ||
        e.code === 37 ||
        /Bootstrap failed: (5|37)|Input\/output error|already in progress/i.test(combined);
      if (!isTransient || attempt === delays.length) {
        throw err;
      }
      await sleep(delays[attempt]!);
    }
  }
  throw lastErr;
}

export const darwinServiceAdapter: PlatformServiceAdapter = {
  async install(opts: ServiceInstallOptions): Promise<string> {
    fs.mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
    hardenPermissions(opts.stateDir, true);

    const logPath = path.join(opts.stateDir, "daemon-service.log");
    const wrapperPath = getMacLaunchWrapperPath(opts.stateDir);
    const wrapperContent = buildMacLaunchWrapperScript(opts, logPath);
    writeFileAtomic(wrapperPath, wrapperContent, 0o700);

    const agentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
    fs.mkdirSync(agentsDir, { recursive: true });
    const plistPath = path.join(agentsDir, `${MAC_LABEL}.plist`);
    const plist = buildMacLaunchAgentPlist(opts, logPath, wrapperPath);
    writeFileAtomic(plistPath, plist, 0o600);

    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFileAsync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
      timeout: 10_000,
    }).catch(() => {});
    await waitForBootoutComplete(uid, 5_000);
    await bootstrapWithRetry(uid, plistPath);

    return `Installed and started macOS LaunchAgent "${plistPath}" (wrapper: ${wrapperPath}).`;
  },

  async uninstall(stateDir: string): Promise<string> {
    const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFileAsync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
      timeout: 10_000,
    }).catch(() => {});
    if (fs.existsSync(plistPath)) fs.rmSync(plistPath, { force: true });
    const wrapperPath = getMacLaunchWrapperPath(stateDir);
    if (fs.existsSync(wrapperPath)) fs.rmSync(wrapperPath, { force: true });
    return `Uninstalled macOS LaunchAgent "${plistPath}".`;
  },

  async status(): Promise<string> {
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
  },

  async restart(): Promise<string> {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    await execFileAsync("launchctl", ["kickstart", "-k", `gui/${uid}/${MAC_LABEL}`], {
      timeout: 10_000,
    });
    return `Restarted macOS LaunchAgent "${MAC_LABEL}".`;
  },
};
