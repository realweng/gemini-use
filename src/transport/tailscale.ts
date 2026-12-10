import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const ALLOWED_FUNNEL_PORTS = [443, 8443, 10000] as const;
export type FunnelPort = (typeof ALLOWED_FUNNEL_PORTS)[number];

export interface TailscaleNodeInfo {
  running: boolean;
  backendState: string;
  dnsName: string | null;
  magicDnsEnabled: boolean;
  funnelCapable: boolean;
}

export interface TailscaleFunnelMappingInfo {
  funnelEnabledOnPort: boolean;
  mappedProxyTarget: string | null;
  matchesLocalPort: boolean;
  conflictTarget: string | null;
}

export interface TailscaleDetectionResult {
  ok: boolean;
  binaryPath: string | null;
  node?: TailscaleNodeInfo;
  funnel?: TailscaleFunnelMappingInfo;
  publicUrl?: string;
  dualDaemonWarning?: string;
  diagnostics: string[];
}

export interface ActiveTailscaleBinaryResult {
  binaryPath: string | null;
  activeNode?: TailscaleNodeInfo;
  dualDaemonWarning?: string;
  diagnostics: string[];
}

export interface FunnelExposureCheckResult {
  status: "active" | "inactive" | "error";
  exposedPorts: number[];
  detail?: string;
}

export function isWslEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  procVersionReader: () => string = () => {
    try {
      return fs.readFileSync("/proc/version", "utf8");
    } catch {
      return "";
    }
  }
): boolean {
  if (process.platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  return /microsoft|wsl/i.test(procVersionReader());
}

export function listTailscaleCandidates(
  env: NodeJS.ProcessEnv = process.env,
  preferredBin?: string
): string[] {
  const raw: string[] = [];
  const fromEnv = env.GEMINI_USE_TAILSCALE_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) raw.push(fromEnv);
  if (preferredBin && fs.existsSync(preferredBin)) raw.push(preferredBin);

  let platformCandidates: string[];
  if (process.platform === "win32") {
    platformCandidates = [
      "C:\\Program Files\\Tailscale\\tailscale.exe",
      "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
    ];
  } else if (process.platform === "darwin") {
    platformCandidates = [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ];
  } else {
    platformCandidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
    if (isWslEnvironment(env)) {
      platformCandidates.push(
        "/mnt/c/Program Files/Tailscale/tailscale.exe",
        "/mnt/c/Program Files (x86)/Tailscale/tailscale.exe"
      );
    }
  }

  for (const p of platformCandidates) {
    if (fs.existsSync(p)) raw.push(p);
  }

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const p of raw) {
    const key = process.platform === "win32" ? p.toLowerCase() : p;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(p);
    }
  }

  if (deduped.length === 0) {
    deduped.push("tailscale");
  }
  return deduped;
}

export function findTailscaleBinary(preferredBin?: string): string | null {
  return listTailscaleCandidates(process.env, preferredBin)[0] ?? null;
}

export function formatOperatorHint(username?: string): string {
  let candidate = username;
  if (!candidate) {
    try {
      candidate = os.userInfo().username;
    } catch {
      candidate = undefined;
    }
  }
  if (candidate && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(candidate)) {
    return `sudo tailscale set --operator='${candidate}'`;
  }
  return 'sudo tailscale set --operator="<your-username>"';
}

export function parseTailscaleStatusJson(raw: string): TailscaleNodeInfo {
  const parsed = JSON.parse(raw) as {
    BackendState?: string;
    Self?: {
      DNSName?: string;
      CapMap?: Record<string, unknown>;
    };
    CurrentTailnet?: {
      MagicDNSEnabled?: boolean;
    };
  };

  const backendState = parsed.BackendState ?? "Unknown";
  const running = backendState === "Running";
  const rawDns = parsed.Self?.DNSName?.trim() ?? "";
  const dnsName = rawDns ? rawDns.replace(/\.+$/, "").toLowerCase() : null;
  const magicDnsEnabled = parsed.CurrentTailnet?.MagicDNSEnabled !== false && Boolean(dnsName);

  const capMap = parsed.Self?.CapMap ?? {};
  const capKeys = Object.keys(capMap).map((k) => k.toLowerCase());
  const funnelCapable =
    capKeys.length === 0 ||
    capKeys.some((k) => k === "funnel" || k.endsWith("/funnel") || k.includes("funnel"));

  return {
    running,
    backendState,
    dnsName,
    magicDnsEnabled,
    funnelCapable,
  };
}

function getCaseInsensitiveValue<T>(
  record: Record<string, T> | undefined,
  targetKey: string
): T | undefined {
  if (!record) return undefined;
  if (targetKey in record) return record[targetKey];
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function isLoopbackProxyTarget(target: string, localPort: number): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;

  try {
    const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    const isLoopback =
      host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    return isLoopback && port === localPort;
  } catch {
    return false;
  }
}

export function parseTailscaleFunnelStatusJson(
  raw: string,
  dnsName: string,
  localPort: number,
  funnelPort: number = 443
): TailscaleFunnelMappingInfo {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") {
    return {
      funnelEnabledOnPort: false,
      mappedProxyTarget: null,
      matchesLocalPort: false,
      conflictTarget: null,
    };
  }

  const parsed = JSON.parse(trimmed) as {
    AllowFunnel?: Record<string, boolean>;
    Web?: Record<
      string,
      {
        Handlers?: Record<string, { Proxy?: string }>;
      }
    >;
  };

  const hostPortKey = `${dnsName}:${funnelPort}`;
  const allowFunnel = Boolean(getCaseInsensitiveValue(parsed.AllowFunnel, hostPortKey));
  const webEntry = getCaseInsensitiveValue(parsed.Web, hostPortKey);
  const proxyTarget = webEntry?.Handlers?.["/"]?.Proxy ?? null;
  const matchesLocalPort = proxyTarget ? isLoopbackProxyTarget(proxyTarget, localPort) : false;

  const conflictTarget = proxyTarget && !matchesLocalPort ? proxyTarget : null;
  return {
    funnelEnabledOnPort: allowFunnel,
    mappedProxyTarget: proxyTarget,
    matchesLocalPort,
    conflictTarget,
  };
}

export interface FunnelPortMapping {
  port: number;
  protocol: "https" | "tcp" | "tls-terminated-tcp";
}

/**
 * Inspects ALL AllowFunnel=true entries (across all ports, all Web handler paths,
 * and TCP forwards) and returns every external Funnel mapping forwarding to `localPort`.
 */
export function findFunnelMappingsForLocalPort(
  raw: string,
  localPort: number
): FunnelPortMapping[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") return [];

  const parsed = JSON.parse(trimmed) as {
    AllowFunnel?: Record<string, boolean>;
    Web?: Record<
      string,
      {
        Handlers?: Record<string, { Proxy?: string }>;
      }
    >;
    TCP?: Record<
      string,
      {
        TCPForward?: string;
        TerminateTLS?: string;
      }
    >;
  };

  const allowFunnel = parsed.AllowFunnel ?? {};
  const seen = new Set<string>();
  const mappings: FunnelPortMapping[] = [];

  for (const [hostPortKey, allowed] of Object.entries(allowFunnel)) {
    if (!allowed) continue;
    const lastColon = hostPortKey.lastIndexOf(":");
    if (lastColon === -1) continue;
    const extPort = Number(hostPortKey.slice(lastColon + 1));
    if (!Number.isInteger(extPort) || extPort < 1 || extPort > 65535) continue;

    // 1. Check all HTTP/Web handler paths on this host:port
    const webEntry = getCaseInsensitiveValue(parsed.Web, hostPortKey);
    const handlers = webEntry?.Handlers ?? {};
    for (const handler of Object.values(handlers)) {
      if (handler?.Proxy && isLoopbackProxyTarget(handler.Proxy, localPort)) {
        const k = `https:${extPort}`;
        if (!seen.has(k)) {
          seen.add(k);
          mappings.push({ port: extPort, protocol: "https" });
        }
        break;
      }
    }

    // 2. Check TCP / TLS-terminated TCP forward on this external port
    const tcpEntry = parsed.TCP?.[String(extPort)];
    if (tcpEntry?.TCPForward && isLoopbackProxyTarget(tcpEntry.TCPForward, localPort)) {
      const protocol = tcpEntry.TerminateTLS ? "tls-terminated-tcp" : "tcp";
      const k = `${protocol}:${extPort}`;
      if (!seen.has(k)) {
        seen.add(k);
        mappings.push({ port: extPort, protocol });
      }
    }
  }

  return mappings.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

export function findFunnelPortsForLocalPort(raw: string, localPort: number): number[] {
  return Array.from(new Set(findFunnelMappingsForLocalPort(raw, localPort).map((m) => m.port))).sort(
    (a, b) => a - b
  );
}

export function formatTailscalePublicUrl(dnsName: string, funnelPort: number = 443): string {
  return funnelPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${funnelPort}`;
}

function resolveCanonicalTailscaleTarget(bin: string): string {
  let resolved = bin;
  try {
    resolved = fs.realpathSync(bin);
  } catch {
    resolved = bin;
  }
  if (process.platform === "darwin" && resolved !== "/Applications/Tailscale.app/Contents/MacOS/Tailscale") {
    try {
      const st = fs.statSync(resolved);
      if (st.isFile() && st.size > 0 && st.size <= 2048) {
        const snippet = fs.readFileSync(resolved, "utf8");
        if (snippet.includes("/Applications/Tailscale.app/Contents/MacOS/Tailscale")) {
          return "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
        }
      }
    } catch {
      // Ignore unreadable candidates
    }
  }
  return resolved;
}

export async function resolveActiveTailscaleBinary(
  preferredBin?: string
): Promise<ActiveTailscaleBinaryResult> {
  const candidates = listTailscaleCandidates(process.env, preferredBin);
  const diagnostics: string[] = [];
  const runningMatches: Array<{ bin: string; node: TailscaleNodeInfo }> = [];
  let firstParsed: { bin: string; node: TailscaleNodeInfo } | null = null;

  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ["status", "--json"], {
        timeout: 4_000,
        windowsHide: true,
      });
      const node = parseTailscaleStatusJson(stdout);
      if (!firstParsed) firstParsed = { bin, node };
      if (node.running) {
        runningMatches.push({ bin, node });
      }
    } catch (err) {
      diagnostics.push(
        `Candidate \`${bin}\` failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (runningMatches.length > 0) {
    let dualDaemonWarning: string | undefined;
    if (process.platform === "darwin" && runningMatches.length > 1) {
      const distinctTargets = Array.from(
        new Set(runningMatches.map((m) => resolveCanonicalTailscaleTarget(m.bin)))
      );
      if (distinctTargets.length > 1) {
        const uniqueBins = distinctTargets.join(", ");
        dualDaemonWarning = `Multiple running Tailscale binaries detected on macOS (${uniqueBins}). Using "${runningMatches[0]!.bin}". Consider stopping the duplicate daemon (e.g. Homebrew tailscaled vs Tailscale.app) to avoid Funnel mismatches.`;
      }
    }
    return {
      binaryPath: runningMatches[0]!.bin,
      activeNode: runningMatches[0]!.node,
      dualDaemonWarning,
      diagnostics: [],
    };
  }

  if (firstParsed) {
    return {
      binaryPath: firstParsed.bin,
      activeNode: firstParsed.node,
      diagnostics: [],
    };
  }

  return {
    binaryPath: candidates[0] ?? null,
    diagnostics:
      diagnostics.length > 0
        ? diagnostics
        : ["Tailscale CLI not found. Install Tailscale or set GEMINI_USE_TAILSCALE_BIN."],
  };
}

export async function checkPortExposedByFunnel(
  localPort: number,
  preferredBin?: string
): Promise<FunnelExposureCheckResult> {
  const candidates = listTailscaleCandidates(process.env, preferredBin);
  if (candidates.length === 0) {
    return { status: "inactive", exposedPorts: [] };
  }

  const exposed = new Set<number>();
  const errors: string[] = [];

  for (const binaryPath of candidates) {
    try {
      const { stdout } = await execFileAsync(binaryPath, ["funnel", "status", "--json"], {
        timeout: 1_500,
        windowsHide: true,
      });
      for (const port of findFunnelPortsForLocalPort(stdout, localPort)) {
        exposed.add(port);
      }
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      const combined = `${e.code ?? ""} ${e.message ?? ""} ${e.stderr ?? ""}`.toLowerCase();
      if (
        e.code === "ENOENT" ||
        combined.includes("failed to connect to local tailscaled") ||
        combined.includes("is tailscale running") ||
        combined.includes("tailscale is stopped")
      ) {
        continue;
      }
      errors.push(
        e.killed
          ? `${binaryPath}: timed out checking funnel status (1.5s limit)`
          : `${binaryPath}: ${e.message || String(err)}`
      );
    }
  }

  if (exposed.size > 0) {
    return {
      status: "active",
      exposedPorts: Array.from(exposed).sort((a, b) => a - b),
    };
  }
  if (errors.length > 0) {
    return {
      status: "error",
      exposedPorts: [],
      detail: errors.join("; "),
    };
  }
  return { status: "inactive", exposedPorts: [] };
}

export async function detectTailscaleFunnel(
  localPort: number,
  funnelPort: number = 443,
  preferredBin?: string
): Promise<TailscaleDetectionResult> {
  const resolved = await resolveActiveTailscaleBinary(preferredBin);
  const diagnostics: string[] = [...resolved.diagnostics];

  if (!resolved.binaryPath || !resolved.activeNode) {
    return {
      ok: false,
      binaryPath: resolved.binaryPath,
      diagnostics:
        diagnostics.length > 0
          ? diagnostics
          : [
              "Tailscale CLI not found or not running. Install Tailscale, sign in, or set GEMINI_USE_TAILSCALE_BIN.",
            ],
    };
  }

  const binaryPath = resolved.binaryPath;
  const node = resolved.activeNode;
  if (!node.running) {
    diagnostics.push(
      `Tailscale backend state is "${node.backendState}". Sign in and start Tailscale first.`
    );
  }
  if (!node.dnsName || !node.magicDnsEnabled) {
    diagnostics.push(
      "Tailscale MagicDNS is disabled or DNSName is empty. Enable MagicDNS & HTTPS in Tailscale Admin Console -> DNS."
    );
  }
  if (!node.funnelCapable) {
    diagnostics.push(
      'Tailscale Funnel capability is missing in your Tailnet ACL. Add "attr": ["funnel"] under nodeAttrs.'
    );
  }

  if (!node.running || !node.dnsName) {
    return {
      ok: false,
      binaryPath,
      node,
      dualDaemonWarning: resolved.dualDaemonWarning,
      diagnostics,
    };
  }

  let funnel: TailscaleFunnelMappingInfo = {
    funnelEnabledOnPort: false,
    mappedProxyTarget: null,
    matchesLocalPort: false,
    conflictTarget: null,
  };
  try {
    const res = await execFileAsync(binaryPath, ["funnel", "status", "--json"], {
      timeout: 8_000,
      windowsHide: true,
    });
    funnel = parseTailscaleFunnelStatusJson(res.stdout, node.dnsName, localPort, funnelPort);
  } catch {
    diagnostics.push("Could not read `tailscale funnel status --json`; Funnel may not be configured yet.");
  }

  if (funnel.conflictTarget) {
    diagnostics.push(
      `Tailscale Funnel port ${funnelPort} is already mapped to "${funnel.conflictTarget}". Pass --funnel-port 8443 or 10000 to avoid overwriting it.`
    );
  }

  const publicUrl = formatTailscalePublicUrl(node.dnsName, funnelPort);
  return {
    ok: diagnostics.length === 0 && funnel.funnelEnabledOnPort && funnel.matchesLocalPort,
    binaryPath,
    node,
    funnel,
    publicUrl,
    dualDaemonWarning: resolved.dualDaemonWarning,
    diagnostics,
  };
}

export async function enableTailscaleFunnel(
  localPort: number,
  funnelPort: number = 443,
  preferredBin?: string
): Promise<{
  ok: boolean;
  publicUrl?: string;
  binaryPath?: string;
  approvalUrl?: string;
  dualDaemonWarning?: string;
  message: string;
}> {
  const detection = await detectTailscaleFunnel(localPort, funnelPort, preferredBin);
  if (!detection.binaryPath || !detection.node?.running || !detection.node.dnsName) {
    return {
      ok: false,
      binaryPath: detection.binaryPath ?? undefined,
      dualDaemonWarning: detection.dualDaemonWarning,
      message: detection.diagnostics.join("\n"),
    };
  }
  if (detection.funnel?.conflictTarget) {
    return {
      ok: false,
      binaryPath: detection.binaryPath,
      dualDaemonWarning: detection.dualDaemonWarning,
      message: detection.diagnostics.join("\n"),
    };
  }

  const publicUrl = formatTailscalePublicUrl(detection.node.dnsName, funnelPort);
  if (detection.funnel?.funnelEnabledOnPort && detection.funnel.matchesLocalPort) {
    return {
      ok: true,
      publicUrl,
      binaryPath: detection.binaryPath,
      dualDaemonWarning: detection.dualDaemonWarning,
      message: `Tailscale Funnel is already active: ${publicUrl} -> localhost:${localPort}`,
    };
  }

  const args =
    funnelPort === 443
      ? ["funnel", "--bg", String(localPort)]
      : ["funnel", "--bg", `--https=${funnelPort}`, String(localPort)];

  try {
    const { stdout, stderr } = await execFileAsync(detection.binaryPath, args, {
      timeout: 15_000,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`;
    const approvalMatch = combined.match(/https:\/\/login\.tailscale\.com\/f\/funnel[^\s)]+/);
    if (approvalMatch) {
      return {
        ok: false,
        publicUrl,
        binaryPath: detection.binaryPath,
        approvalUrl: approvalMatch[0],
        dualDaemonWarning: detection.dualDaemonWarning,
        message: `Tailscale requires one-time Funnel approval in your browser:\n  ${approvalMatch[0]}\nOpen that URL, enable Funnel, then re-run \`gemini-use remote init\`.`,
      };
    }
    return {
      ok: true,
      publicUrl,
      binaryPath: detection.binaryPath,
      dualDaemonWarning: detection.dualDaemonWarning,
      message: `Tailscale Funnel enabled: ${publicUrl} -> localhost:${localPort}`,
    };
  } catch (err) {
    const errObj = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${errObj.stdout ?? ""}\n${errObj.stderr ?? ""}\n${errObj.message ?? ""}`;
    const approvalMatch = combined.match(/https:\/\/login\.tailscale\.com\/f\/funnel[^\s)]+/);
    if (approvalMatch) {
      return {
        ok: false,
        publicUrl,
        binaryPath: detection.binaryPath,
        approvalUrl: approvalMatch[0],
        dualDaemonWarning: detection.dualDaemonWarning,
        message: `Tailscale requires one-time Funnel approval in your browser:\n  ${approvalMatch[0]}\nOpen that URL, enable Funnel, then re-run \`gemini-use remote init\`.`,
      };
    }
    const isPermDenied = /access denied|operator|permission denied|requires root/i.test(combined);
    const hint = isPermDenied
      ? `\nTip: grant your user Tailscale operator permission (never run automatically):\n  ${formatOperatorHint()}`
      : "";
    return {
      ok: false,
      publicUrl,
      binaryPath: detection.binaryPath,
      dualDaemonWarning: detection.dualDaemonWarning,
      message: `Failed to enable Tailscale Funnel: ${combined.trim()}${hint}`,
    };
  }
}

export async function disableTailscaleFunnel(
  localPort: number,
  funnelPort?: number,
  preferredBin?: string
): Promise<{
  ok: boolean;
  disabledPorts: number[];
  message: string;
}> {
  const resolved = await resolveActiveTailscaleBinary(preferredBin);
  if (!resolved.binaryPath) {
    return {
      ok: false,
      disabledPorts: [],
      message: "Tailscale CLI not found; skipped disabling Funnel.",
    };
  }

  let mappingsToDisable: FunnelPortMapping[] = [];
  try {
    const { stdout } = await execFileAsync(resolved.binaryPath, ["funnel", "status", "--json"], {
      timeout: 8_000,
      windowsHide: true,
    });
    mappingsToDisable = findFunnelMappingsForLocalPort(stdout, localPort);
  } catch {
    if (funnelPort !== undefined) {
      mappingsToDisable = [{ port: funnelPort, protocol: "https" }];
    }
  }

  if (mappingsToDisable.length === 0) {
    return {
      ok: true,
      disabledPorts: [],
      message: `No Tailscale Funnel mapping found for local port ${localPort}.`,
    };
  }

  const disabledPorts: number[] = [];
  const errors: string[] = [];

  for (const mapping of mappingsToDisable) {
    const flag =
      mapping.protocol === "tcp"
        ? `--tcp=${mapping.port}`
        : mapping.protocol === "tls-terminated-tcp"
          ? `--tls-terminated-tcp=${mapping.port}`
          : `--https=${mapping.port}`;
    try {
      await execFileAsync(resolved.binaryPath, ["funnel", flag, "off"], {
        timeout: 10_000,
        windowsHide: true,
      });
      if (!disabledPorts.includes(mapping.port)) {
        disabledPorts.push(mapping.port);
      }
    } catch (err) {
      errors.push(
        `${mapping.protocol}:${mapping.port}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      disabledPorts,
      message: `Partially disabled Funnel (disabled: [${disabledPorts.join(", ")}]; errors: ${errors.join("; ")}).`,
    };
  }

  return {
    ok: true,
    disabledPorts,
    message: `Disabled Tailscale Funnel for local port ${localPort} on external port(s): ${disabledPorts.join(", ")}.`,
  };
}
