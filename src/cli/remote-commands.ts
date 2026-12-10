import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadGlobalConfig } from "../config/loader.js";
import { MAX_PORT, MIN_PORT } from "../config/schema.js";
import { callAdminIpc } from "../transport/admin-ipc.js";
import { normalizePublicBaseUrl } from "../transport/oauth-crypto.js";
import { OAuthStore } from "../transport/oauth-store.js";
import type { RemoteSavedConfig } from "../transport/oauth-types.js";
import {
  getAutoStartServiceStatus,
  installAutoStartService,
  loadRemoteConfig,
  removeRemoteConfig,
  restartAutoStartService,
  saveRemoteConfig,
  uninstallAutoStartService,
} from "../transport/service-manager.js";
import {
  ALLOWED_FUNNEL_PORTS,
  checkPortExposedByFunnel,
  detectTailscaleFunnel,
  disableTailscaleFunnel,
  enableTailscaleFunnel,
  formatTailscalePublicUrl,
} from "../transport/tailscale.js";

export function getArgValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length && !argv[idx + 1]!.startsWith("--")) {
    return argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

export function parsePortArg(
  raw: string | undefined,
  fallback: number,
  flagName: string,
  minPort = MIN_PORT,
  maxPort = MAX_PORT
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < minPort || n > maxPort) {
    throw new Error(
      `Invalid ${flagName} "${raw}". Expected an integer port between ${minPort} and ${maxPort}.`
    );
  }
  return n;
}

export interface ResolvedRuntimeConfig {
  mode: "remote" | "local";
  oauth: boolean;
  host: string;
  port: number;
  publicUrl?: string;
}

export function resolveRuntimeConfig(input: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  transport: { mode: "remote" | "local"; remotePort: number; localPort: number };
  savedRemote: RemoteSavedConfig | null;
}): ResolvedRuntimeConfig {
  const { argv, transport, savedRemote } = input;
  const env = input.env ?? process.env;

  if (transport.remotePort === transport.localPort) {
    throw new Error(
      `Invalid transport configuration: remotePort (${transport.remotePort}) and localPort (${transport.localPort}) must be different.`
    );
  }

  const hasLocalFlag = argv.includes("--local");
  const oauthEnv = env.GEMINI_USE_OAUTH?.trim().toLowerCase();
  const hasOAuthFlag =
    argv.includes("--oauth") || oauthEnv === "true" || oauthEnv === "1" || oauthEnv === "yes";
  const explicitPublicUrl =
    getArgValue(argv, "--public-url") ?? env.GEMINI_USE_PUBLIC_URL?.trim() ?? undefined;

  if (hasLocalFlag && (hasOAuthFlag || Boolean(explicitPublicUrl))) {
    throw new Error("Conflicting flags: --local cannot be combined with --oauth or --public-url.");
  }

  const envTransportMode = env.GEMINI_USE_TRANSPORT_MODE?.trim().toLowerCase();
  let mode: "remote" | "local";
  if (hasLocalFlag) {
    mode = "local";
  } else if (hasOAuthFlag || explicitPublicUrl) {
    mode = "remote";
  } else if (envTransportMode === "local" || envTransportMode === "remote") {
    mode = envTransportMode;
  } else {
    mode = transport.mode;
  }

  if (mode === "remote") {
    const publicUrl = explicitPublicUrl ?? savedRemote?.publicUrl;
    if (!publicUrl) {
      throw new Error(
        "Remote OAuth mode requires a configured public URL. Run `gemini-use remote init` first, pass `--public-url <https://...>`, or pass `--local` to run a local daemon without OAuth."
      );
    }
    const port = parsePortArg(
      getArgValue(argv, "--port") ?? env.GEMINI_USE_PORT,
      savedRemote?.port ?? transport.remotePort,
      "--port"
    );
    const host = env.GEMINI_USE_HOST?.trim() || savedRemote?.host || "127.0.0.1";
    return { mode: "remote", oauth: true, host, port, publicUrl };
  }

  const port = parsePortArg(
    getArgValue(argv, "--port") ?? env.GEMINI_USE_PORT,
    transport.localPort,
    "--port"
  );
  const host = env.GEMINI_USE_HOST?.trim() || "127.0.0.1";
  return { mode: "local", oauth: false, host, port };
}

function defaultEntryScriptPath(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), "..", "index.js");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

async function waitForPortRelease(port: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isLoopbackPortFree(port)) return true;
    await sleep(200);
  }
  return isLoopbackPortFree(port);
}

async function verifyOAuthDaemonLoopback(
  port: number,
  timeoutMs = 10_000
): Promise<{ ok: boolean; detail: string }> {
  const healthUrl = `http://127.0.0.1:${port}/health`;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const deadline = Date.now() + timeoutMs;
  let lastError = "Daemon did not respond to /health";

  while (Date.now() < deadline) {
    try {
      const healthRes = await fetch(healthUrl, {
        method: "GET",
        signal: AbortSignal.timeout(1_500),
      });
      if (healthRes.ok) {
        const body = (await healthRes.json()) as {
          ok?: unknown;
          name?: unknown;
          authMode?: unknown;
        };
        if (body.ok === true && body.name === "gemini-use") {
          if (body.authMode !== "oauth") {
            return {
              ok: false,
              detail: `Expected authMode="oauth" on ${healthUrl}, got "${String(body.authMode)}".`,
            };
          }
          // Verify unauthenticated POST /mcp is rejected with 401
          const mcpRes = await fetch(mcpUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
            signal: AbortSignal.timeout(1_500),
          });
          await mcpRes.body?.cancel().catch(() => {});
          if (mcpRes.status !== 401) {
            return {
              ok: false,
              detail: `Security check failed: unauthenticated POST ${mcpUrl} returned HTTP ${mcpRes.status} (expected 401).`,
            };
          }
          return {
            ok: true,
            detail: `Verified OAuth daemon on 127.0.0.1:${port} (authMode=oauth, unauthenticated /mcp -> 401).`,
          };
        }
      } else {
        await healthRes.body?.cancel().catch(() => {});
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(250);
  }

  return { ok: false, detail: lastError };
}

export async function handleCliSubcommand(argv: string[]): Promise<boolean> {
  const [cmd, sub] = argv;
  if (cmd !== "remote" && cmd !== "oauth" && cmd !== "service") {
    return false;
  }

  const config = loadGlobalConfig();
  const stateDir = config.runtime.stateDir;

  if (cmd === "remote") {
    if (sub === "init") {
      const port = parsePortArg(
        getArgValue(argv, "--port") ?? process.env.GEMINI_USE_PORT,
        config.transport.remotePort,
        "--port"
      );
      const funnelPort = parsePortArg(getArgValue(argv, "--funnel-port"), 443, "--funnel-port", 1);
      const explicitPublicUrl =
        getArgValue(argv, "--public-url") ?? process.env.GEMINI_USE_PUBLIC_URL;
      const noService = argv.includes("--no-service");

      if (!explicitPublicUrl && !(ALLOWED_FUNNEL_PORTS as readonly number[]).includes(funnelPort)) {
        console.error(
          `Invalid --funnel-port "${funnelPort}". Tailscale Funnel supports: 443, 8443, 10000.`
        );
        process.exit(1);
      }

      const existingRemote = loadRemoteConfig(stateDir);
      let publicUrl: string;
      let mode: "tailscale" | "custom";
      let tailscaleBin: string | undefined;

      // 1. Upfront publicUrl discovery & Tailscale preflight (BEFORE exposing Funnel)
      if (explicitPublicUrl) {
        publicUrl = normalizePublicBaseUrl(explicitPublicUrl);
        mode = "custom";
        console.log(`[gemini-use] Using custom public URL: ${publicUrl}`);
      } else {
        console.log(
          `[gemini-use] Inspecting Tailscale node & Funnel readiness (https:${funnelPort} -> 127.0.0.1:${port})...`
        );
        const detection = await detectTailscaleFunnel(port, funnelPort, existingRemote?.tailscaleBin);
        if (detection.dualDaemonWarning) {
          console.warn(`[gemini-use] Warning: ${detection.dualDaemonWarning}`);
        }
        if (!detection.binaryPath || !detection.node?.running || !detection.node.dnsName) {
          console.error(detection.diagnostics.join("\n"));
          process.exit(1);
        }
        if (detection.funnel?.conflictTarget) {
          console.error(detection.diagnostics.join("\n"));
          process.exit(1);
        }
        publicUrl = formatTailscalePublicUrl(detection.node.dnsName, funnelPort);
        mode = "tailscale";
        tailscaleBin = detection.binaryPath;
        console.log(`[gemini-use] Active Tailscale CLI: ${tailscaleBin} (target: ${publicUrl})`);
      }

      // 2. Pre-initialize SQLite OAuth store & harden ACLs
      const store = new OAuthStore(stateDir);
      store.close();
      console.log(
        `[gemini-use] Initialized Hash-Only OAuth store: ${path.join(stateDir, "oauth.db")}`
      );

      // 3. Stop any existing managed service & ensure loopback port is free
      let serviceInstalled = false;
      if (!noService) {
        await uninstallAutoStartService(stateDir).catch(() => {});
        const portFree = await waitForPortRelease(port, 3_000);
        if (!portFree) {
          console.error(
            `[gemini-use] Port 127.0.0.1:${port} is currently occupied by another process (refusing to kill unmanaged processes). Stop it first or pass --port <other>.`
          );
          process.exit(1);
        }

        // 4. Install & start OAuth service BEFORE enabling Funnel (fail-closed)
        const msg = await installAutoStartService({
          nodePath: process.execPath,
          entryScriptPath: defaultEntryScriptPath(),
          stateDir,
          publicUrl,
          port,
          host: "127.0.0.1",
          oauth: true,
        });
        serviceInstalled = true;
        console.log(`[gemini-use] ${msg}`);

        // 5. Verify loopback OAuth daemon health + 401 on unauthenticated /mcp
        const verify = await verifyOAuthDaemonLoopback(port, 10_000);
        if (!verify.ok) {
          console.error(`[gemini-use] OAuth daemon verification failed: ${verify.detail}`);
          console.error(
            `[gemini-use] Rolling back OS service... Check ${path.join(stateDir, "daemon-service.log")} for details.`
          );
          await uninstallAutoStartService(stateDir).catch(() => {});
          process.exit(1);
        }
        console.log(`[gemini-use] ${verify.detail}`);
      } else {
        // --no-service: still fail closed by verifying an OAuth daemon is active on loopback
        const verify = await verifyOAuthDaemonLoopback(port, 3_000);
        if (!verify.ok) {
          console.error(
            `[gemini-use] --no-service requires a running OAuth daemon on 127.0.0.1:${port} before exposing Funnel: ${verify.detail}`
          );
          process.exit(1);
        }
        console.log(`[gemini-use] ${verify.detail}`);
      }

      // 6. Enable Tailscale Funnel LAST (only after OAuth daemon is verified active)
      if (mode === "tailscale") {
        console.log(
          `[gemini-use] Enabling Tailscale Funnel (https:${funnelPort} -> 127.0.0.1:${port})...`
        );
        const tsRes = await enableTailscaleFunnel(port, funnelPort, tailscaleBin);
        console.log(tsRes.message);
        if (!tsRes.ok || !tsRes.publicUrl) {
          if (tsRes.approvalUrl) {
            // Persist remote.json so remote doctor / remote disable / retry see the pending state
            saveRemoteConfig(stateDir, {
              publicUrl: tsRes.publicUrl ?? publicUrl,
              host: "127.0.0.1",
              port,
              funnelPort,
              mode,
              tailscaleBin: tsRes.binaryPath ?? tailscaleBin,
              updatedAt: new Date().toISOString(),
            });
          } else {
            await disableTailscaleFunnel(port, funnelPort, tsRes.binaryPath ?? tailscaleBin).catch(
              () => {}
            );
            if (serviceInstalled) {
              console.error("[gemini-use] Rolling back OS service after Funnel setup failure...");
              await uninstallAutoStartService(stateDir).catch(() => {});
            }
          }
          process.exit(1);
        }
        publicUrl = tsRes.publicUrl;
        tailscaleBin = tsRes.binaryPath ?? tailscaleBin;
      }

      // 7. Persist remote.json (0600)
      const savedPath = saveRemoteConfig(stateDir, {
        publicUrl,
        host: "127.0.0.1",
        port,
        funnelPort: mode === "tailscale" ? funnelPort : undefined,
        mode,
        tailscaleBin,
        updatedAt: new Date().toISOString(),
      });
      console.log(`[gemini-use] Saved remote config: ${savedPath}`);

      console.log("");
      console.log("=== Ready for Gemini Desktop (Remote HTTPS MCP) ===");
      console.log(`MCP Server URL : ${publicUrl}/mcp`);
      console.log("Pairing State  : CLOSED (safe by default)");
      console.log("");
      console.log("Next step:");
      console.log(
        "  1. Run `node dist/index.js oauth pair` (or `gemini-use oauth pair`) to open a 5-minute pairing window."
      );
      console.log(
        `  2. In Gemini Desktop: Customize -> Connected Apps -> + Custom -> paste ${publicUrl}/mcp`
      );
      console.log(
        "  3. Enter the one-time Passcode shown in your terminal on the browser approval page."
      );
      return true;
    }

    if (sub === "disable") {
      const revokeAll = argv.includes("--revoke-all");
      const force = argv.includes("--force");
      const saved = loadRemoteConfig(stateDir);
      const targetPort = saved?.port ?? config.transport.remotePort;

      // 1. Disable Tailscale Funnel and verify exposure is actually cleared
      const tsRes = await disableTailscaleFunnel(
        targetPort,
        saved?.funnelPort,
        saved?.tailscaleBin
      ).catch((err) => ({
        ok: false,
        disabledPorts: [] as number[],
        message: `Tailscale Funnel cleanup error: ${err instanceof Error ? err.message : String(err)}`,
      }));
      console.log(`[gemini-use] ${tsRes.message}`);

      if (!force) {
        const postCheck = await checkPortExposedByFunnel(targetPort, saved?.tailscaleBin);
        if (postCheck.status === "active") {
          console.error(
            `[gemini-use] Refusing to remove remote.json: Tailscale Funnel is STILL exposing local port ${targetPort} on external port(s) [${postCheck.exposedPorts.join(", ")}]. ` +
              "Disable Funnel manually (or check Tailscale operator permissions), then re-run `gemini-use remote disable`, or pass `--force`."
          );
          process.exit(1);
        }
        if (postCheck.status === "error") {
          console.error(
            `[gemini-use] Refusing to remove remote.json: could not verify Tailscale Funnel is disabled (${postCheck.detail ?? "unknown error"}). ` +
              "Verify Funnel is off and re-run, or pass `--force`."
          );
          process.exit(1);
        }
      }

      const svcRes = await uninstallAutoStartService(stateDir).catch(
        (err) =>
          `OS service uninstall error (continuing): ${err instanceof Error ? err.message : String(err)}`
      );
      console.log(`[gemini-use] ${svcRes}`);

      const removed = removeRemoteConfig(stateDir);
      console.log(
        removed
          ? `[gemini-use] Removed remote config (${path.join(stateDir, "remote.json")}).`
          : "[gemini-use] No remote.json found (already clean)."
      );

      if (revokeAll) {
        try {
          const res = await callAdminIpc(stateDir, "POST", "/revoke-all", { keepClients: false });
          console.log("[gemini-use] Revoked all OAuth clients & sessions:", JSON.stringify(res));
        } catch {
          const store = new OAuthStore(stateDir);
          const res = store.revokeAll(false);
          store.close();
          console.log("[gemini-use] Revoked all OAuth clients & sessions in oauth.db:", JSON.stringify(res));
        }
      } else {
        console.log(
          "[gemini-use] Note: paired OAuth clients in oauth.db were preserved. Pass `--revoke-all` to also revoke all stored tokens and clients."
        );
      }
      return true;
    }

    if (sub === "doctor") {
      const saved = loadRemoteConfig(stateDir);
      const targetPort = saved?.port ?? config.transport.remotePort;
      const targetFunnelPort = saved?.funnelPort ?? 443;

      const [tsDetect, serviceStatus] = await Promise.all([
        detectTailscaleFunnel(targetPort, targetFunnelPort, saved?.tailscaleBin),
        getAutoStartServiceStatus().catch((err) =>
          err instanceof Error ? err.message : String(err)
        ),
      ]);

      let loopbackHealth: Record<string, unknown> = { reachable: false };
      try {
        const res = await fetch(`http://127.0.0.1:${targetPort}/health`, {
          signal: AbortSignal.timeout(1_500),
        });
        if (res.ok) {
          loopbackHealth = { reachable: true, ...((await res.json()) as Record<string, unknown>) };
        } else {
          loopbackHealth = { reachable: false, httpStatus: res.status };
          await res.body?.cancel().catch(() => {});
        }
      } catch (err) {
        loopbackHealth = {
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      let adminIpc: Record<string, unknown> = { reachable: false };
      try {
        const status = await callAdminIpc<Record<string, unknown>>(stateDir, "GET", "/status");
        adminIpc = { reachable: true, ...status };
      } catch {
        adminIpc = { reachable: false };
      }

      console.log(
        JSON.stringify(
          {
            platform: process.platform,
            nodeVersion: process.version,
            transportConfig: config.transport,
            savedRemote: saved,
            tailscale: tsDetect,
            serviceStatus,
            loopbackHealth,
            adminIpc,
          },
          null,
          2
        )
      );
      return true;
    }

    console.error(
      "Usage: gemini-use remote <init|disable|doctor>\n" +
        "  remote init [--port 3847] [--funnel-port 443] [--public-url <https://...>] [--no-service]\n" +
        "  remote disable [--revoke-all] [--force]\n" +
        "  remote doctor"
    );
    process.exit(1);
  }

  if (cmd === "oauth") {
    if (sub === "pair") {
      const ttlRaw = getArgValue(argv, "--ttl");
      const ttlSec = ttlRaw !== undefined ? Number(ttlRaw) : 300;
      if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
        console.error(`Invalid --ttl "${ttlRaw}". Expected a positive number of seconds (30-900).`);
        process.exit(1);
      }
      const res = await callAdminIpc<{
        passcode: string;
        expiresAt: number;
        publicUrl: string;
        mcpUrl: string;
      }>(stateDir, "POST", "/pair/open", { ttlSec });

      const expiresInSec = Math.max(1, Math.round((res.expiresAt - Date.now()) / 1000));
      console.log("");
      console.log("=== Pairing Window OPEN ===");
      console.log(`MCP Server URL    : ${res.mcpUrl}`);
      console.log(`One-Time Passcode : ${res.passcode}`);
      console.log(
        `Expires In        : ${expiresInSec}s (auto-closes immediately after 1 successful approval)`
      );
      console.log("");
      console.log(
        "Paste the MCP Server URL into Gemini Desktop, then enter the Passcode above when prompted."
      );
      return true;
    }

    if (sub === "close") {
      await callAdminIpc(stateDir, "POST", "/pair/close");
      console.log("[gemini-use] Pairing window closed.");
      return true;
    }

    if (sub === "status") {
      try {
        const res = await callAdminIpc<{
          publicUrl: string;
          mcpUrl: string;
          activeSessions: number;
          pairing: { state: string; expiresAt: number | null; failedAttempts: number };
          clients: Array<{
            clientId: string;
            clientName: string;
            revokedAt: number | null;
            activeFamilies: number;
          }>;
        }>(stateDir, "GET", "/status");
        console.log(JSON.stringify({ daemon: "running", ...res }, null, 2));
      } catch {
        const store = new OAuthStore(stateDir);
        const clients = store.listClients();
        store.close();
        const remote = loadRemoteConfig(stateDir);
        console.log(
          JSON.stringify(
            {
              daemon: "offline",
              savedRemote: remote,
              clients: clients.map((c) => ({
                clientId: c.clientId,
                clientName: c.clientName,
                revokedAt: c.revokedAt,
                activeFamilies: c.activeFamilies,
              })),
            },
            null,
            2
          )
        );
      }
      return true;
    }

    if (sub === "revoke") {
      const clientId = argv[2];
      if (!clientId) {
        console.error("Usage: gemini-use oauth revoke <client-id>");
        process.exit(1);
      }
      try {
        const res = await callAdminIpc(stateDir, "POST", "/revoke", { clientId });
        console.log(`[gemini-use] Revoked client ${clientId}:`, JSON.stringify(res));
      } catch {
        const store = new OAuthStore(stateDir);
        const families = store.revokeClient(clientId);
        store.close();
        console.log(
          `[gemini-use] Daemon offline; revoked client ${clientId} in oauth.db (${families.length} families).`
        );
      }
      return true;
    }

    if (sub === "revoke-all") {
      const keepClients = argv.includes("--keep-clients");
      try {
        const res = await callAdminIpc(stateDir, "POST", "/revoke-all", { keepClients });
        console.log("[gemini-use] Revoked all remote OAuth sessions:", JSON.stringify(res));
      } catch {
        const store = new OAuthStore(stateDir);
        const res = store.revokeAll(keepClients);
        store.close();
        console.log(
          "[gemini-use] Daemon offline; revoked all sessions in oauth.db:",
          JSON.stringify(res)
        );
      }
      return true;
    }

    console.error("Usage: gemini-use oauth <pair|close|status|revoke <client-id>|revoke-all>");
    process.exit(1);
  }

  if (cmd === "service") {
    if (sub === "install") {
      const resolved = resolveRuntimeConfig({
        argv,
        transport: config.transport,
        savedRemote: loadRemoteConfig(stateDir),
      });
      const msg = await installAutoStartService({
        nodePath: process.execPath,
        entryScriptPath: defaultEntryScriptPath(),
        stateDir,
        publicUrl: resolved.publicUrl,
        port: resolved.port,
        host: resolved.host,
        oauth: resolved.oauth,
      });
      console.log(`[gemini-use] ${msg}`);
      return true;
    }

    if (sub === "uninstall") {
      const force = argv.includes("--force");
      const saved = loadRemoteConfig(stateDir);
      const targetPort = saved?.port ?? config.transport.remotePort;
      if (!force) {
        const exposure = await checkPortExposedByFunnel(targetPort, saved?.tailscaleBin);
        if (exposure.status === "active") {
          console.error(
            `[gemini-use] Tailscale Funnel is still exposing local port ${targetPort} on external port(s) [${exposure.exposedPorts.join(", ")}]. ` +
              "Run `gemini-use remote disable` to cleanly disable Funnel and uninstall the service, or pass `--force` to uninstall the service only."
          );
          process.exit(1);
        }
        if (exposure.status === "error") {
          console.error(
            `[gemini-use] Could not verify whether Tailscale Funnel is still exposing port ${targetPort} (${exposure.detail ?? "unknown error"}). ` +
              "Check `tailscale funnel status` or pass `--force` to uninstall the service anyway."
          );
          process.exit(1);
        }
      }
      console.log(`[gemini-use] ${await uninstallAutoStartService(stateDir)}`);
      return true;
    }

    if (sub === "status") {
      console.log(await getAutoStartServiceStatus());
      return true;
    }

    if (sub === "restart") {
      console.log(`[gemini-use] ${await restartAutoStartService()}`);
      const saved = loadRemoteConfig(stateDir);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          if (saved) {
            await callAdminIpc(stateDir, "GET", "/status");
            break;
          }
          const res = await fetch(`http://127.0.0.1:${config.transport.localPort}/health`, {
            signal: AbortSignal.timeout(1_000),
          });
          await res.body?.cancel().catch(() => {});
          if (res.ok) break;
        } catch {
          // Daemon still booting after restart
        }
        await sleep(200);
      }
      return true;
    }

    console.error("Usage: gemini-use service <install|uninstall|status|restart>");
    process.exit(1);
  }

  return false;
}
