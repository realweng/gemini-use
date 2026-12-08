import { execFile } from "node:child_process";
import fs from "node:fs";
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
  diagnostics: string[];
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

export function findTailscaleBinary(): string | null {
  const fromEnv = process.env.GEMINI_USE_TAILSCALE_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  let candidates: string[];
  if (process.platform === "win32") {
    candidates = [
      "C:\\Program Files\\Tailscale\\tailscale.exe",
      "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
    ];
  } else if (process.platform === "darwin") {
    candidates = [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ];
  } else {
    candidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
    // In WSL2, allow reusing Windows host Tailscale via WSL interop when not installed in Linux
    if (isWslEnvironment()) {
      candidates.push(
        "/mnt/c/Program Files/Tailscale/tailscale.exe",
        "/mnt/c/Program Files (x86)/Tailscale/tailscale.exe"
      );
    }
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return "tailscale";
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

  let matchesLocalPort = false;
  if (proxyTarget) {
    try {
      const u = new URL(proxyTarget);
      const host = u.hostname.toLowerCase();
      const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
      const isLoopback =
        host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
      matchesLocalPort = isLoopback && port === localPort;
    } catch {
      matchesLocalPort = false;
    }
  }

  const conflictTarget = proxyTarget && !matchesLocalPort ? proxyTarget : null;
  return {
    funnelEnabledOnPort: allowFunnel,
    mappedProxyTarget: proxyTarget,
    matchesLocalPort,
    conflictTarget,
  };
}

export function formatTailscalePublicUrl(dnsName: string, funnelPort: number = 443): string {
  return funnelPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${funnelPort}`;
}

export async function detectTailscaleFunnel(
  localPort: number,
  funnelPort: number = 443
): Promise<TailscaleDetectionResult> {
  const binaryPath = findTailscaleBinary();
  const diagnostics: string[] = [];

  if (!binaryPath) {
    return {
      ok: false,
      binaryPath: null,
      diagnostics: [
        "Tailscale CLI not found. Install Tailscale or set GEMINI_USE_TAILSCALE_BIN.",
      ],
    };
  }

  let statusStdout: string;
  try {
    const res = await execFileAsync(binaryPath, ["status", "--json"], {
      timeout: 8_000,
      windowsHide: true,
    });
    statusStdout = res.stdout;
  } catch (err) {
    return {
      ok: false,
      binaryPath,
      diagnostics: [
        `Failed to execute \`${binaryPath} status --json\`: ${err instanceof Error ? err.message : String(err)}`,
        "Make sure Tailscale is installed, running, and signed in.",
      ],
    };
  }

  const node = parseTailscaleStatusJson(statusStdout);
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
    return { ok: false, binaryPath, node, diagnostics };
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
    diagnostics,
  };
}

export async function enableTailscaleFunnel(
  localPort: number,
  funnelPort: number = 443
): Promise<{
  ok: boolean;
  publicUrl?: string;
  approvalUrl?: string;
  message: string;
}> {
  const detection = await detectTailscaleFunnel(localPort, funnelPort);
  if (!detection.binaryPath || !detection.node?.running || !detection.node.dnsName) {
    return {
      ok: false,
      message: detection.diagnostics.join("\n"),
    };
  }
  if (detection.funnel?.conflictTarget) {
    return {
      ok: false,
      message: detection.diagnostics.join("\n"),
    };
  }

  const publicUrl = formatTailscalePublicUrl(detection.node.dnsName, funnelPort);
  if (detection.funnel?.funnelEnabledOnPort && detection.funnel.matchesLocalPort) {
    return {
      ok: true,
      publicUrl,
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
        approvalUrl: approvalMatch[0],
        message: `Tailscale requires one-time Funnel approval in your browser:\n  ${approvalMatch[0]}\nOpen that URL, enable Funnel, then re-run \`gemini-use remote init\`.`,
      };
    }
    return {
      ok: true,
      publicUrl,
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
        approvalUrl: approvalMatch[0],
        message: `Tailscale requires one-time Funnel approval in your browser:\n  ${approvalMatch[0]}\nOpen that URL, enable Funnel, then re-run \`gemini-use remote init\`.`,
      };
    }
    return {
      ok: false,
      publicUrl,
      message: `Failed to enable Tailscale Funnel: ${combined.trim()}`,
    };
  }
}
