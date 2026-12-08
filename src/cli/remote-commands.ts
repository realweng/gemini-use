import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadGlobalConfig } from "../config/loader.js";
import { callAdminIpc } from "../transport/admin-ipc.js";
import { normalizePublicBaseUrl } from "../transport/oauth-crypto.js";
import { OAuthStore } from "../transport/oauth-store.js";
import {
  getAutoStartServiceStatus,
  installAutoStartService,
  loadRemoteConfig,
  restartAutoStartService,
  saveRemoteConfig,
  uninstallAutoStartService,
} from "../transport/service-manager.js";
import { ALLOWED_FUNNEL_PORTS, enableTailscaleFunnel } from "../transport/tailscale.js";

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
  flagName: string
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected an integer port between 1 and 65535.`);
  }
  return n;
}

function defaultEntryScriptPath(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), "..", "index.js");
}

export async function handleCliSubcommand(argv: string[]): Promise<boolean> {
  const [cmd, sub] = argv;
  if (cmd !== "remote" && cmd !== "oauth" && cmd !== "service") {
    return false;
  }

  const config = loadGlobalConfig();
  const stateDir = config.runtime.stateDir;

  if (cmd === "remote") {
    if (sub !== "init") {
      console.error("Usage: gemini-use remote init [--port 3847] [--funnel-port 443] [--public-url <https://...>] [--no-service]");
      process.exit(1);
    }

    const port = parsePortArg(
      getArgValue(argv, "--port") ?? process.env.GEMINI_USE_PORT,
      3847,
      "--port"
    );
    const funnelPort = parsePortArg(getArgValue(argv, "--funnel-port"), 443, "--funnel-port");
    const explicitPublicUrl = getArgValue(argv, "--public-url") ?? process.env.GEMINI_USE_PUBLIC_URL;
    const noService = argv.includes("--no-service");

    if (!explicitPublicUrl && !(ALLOWED_FUNNEL_PORTS as readonly number[]).includes(funnelPort)) {
      console.error(`Invalid --funnel-port "${funnelPort}". Tailscale Funnel supports: 443, 8443, 10000.`);
      process.exit(1);
    }

    let publicUrl: string;
    let mode: "tailscale" | "custom";

    if (explicitPublicUrl) {
      publicUrl = normalizePublicBaseUrl(explicitPublicUrl);
      mode = "custom";
      console.log(`[gemini-use] Using custom public URL: ${publicUrl}`);
    } else {
      console.log(`[gemini-use] Configuring Tailscale Funnel (https:${funnelPort} -> 127.0.0.1:${port})...`);
      const tsRes = await enableTailscaleFunnel(port, funnelPort);
      console.log(tsRes.message);
      if (!tsRes.ok || !tsRes.publicUrl) {
        process.exit(1);
      }
      publicUrl = tsRes.publicUrl;
      mode = "tailscale";
    }

    const savedPath = saveRemoteConfig(stateDir, {
      publicUrl,
      host: "127.0.0.1",
      port,
      funnelPort: mode === "tailscale" ? funnelPort : undefined,
      mode,
      updatedAt: new Date().toISOString(),
    });
    console.log(`[gemini-use] Saved remote config: ${savedPath}`);

    // Pre-initialize SQLite OAuth store & harden NTFS/POSIX ACLs
    const store = new OAuthStore(stateDir);
    store.close();
    console.log(`[gemini-use] Initialized Hash-Only OAuth store: ${path.join(stateDir, "oauth.db")}`);

    if (!noService) {
      const msg = await installAutoStartService({
        nodePath: process.execPath,
        entryScriptPath: defaultEntryScriptPath(),
        stateDir,
        publicUrl,
        port,
        host: "127.0.0.1",
        oauth: true,
      });
      console.log(`[gemini-use] ${msg}`);
    }

    console.log("");
    console.log("=== Ready for Gemini Desktop (Remote HTTPS MCP) ===");
    console.log(`MCP Server URL : ${publicUrl}/mcp`);
    console.log("Pairing State  : CLOSED (safe by default)");
    console.log("");
    console.log("Next step:");
    console.log("  1. Run `node dist/index.js oauth pair` (or `gemini-use oauth pair`) to open a 5-minute pairing window.");
    console.log(`  2. In Gemini Desktop: Customize -> Connected Apps -> + Custom -> paste ${publicUrl}/mcp`);
    console.log("  3. Enter the one-time Passcode shown in your terminal on the browser approval page.");
    return true;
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
      console.log(`Expires In        : ${expiresInSec}s (auto-closes immediately after 1 successful approval)`);
      console.log("");
      console.log("Paste the MCP Server URL into Gemini Desktop, then enter the Passcode above when prompted.");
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
        console.log(`[gemini-use] Daemon offline; revoked client ${clientId} in oauth.db (${families.length} families).`);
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
        console.log("[gemini-use] Daemon offline; revoked all sessions in oauth.db:", JSON.stringify(res));
      }
      return true;
    }

    console.error("Usage: gemini-use oauth <pair|close|status|revoke <client-id>|revoke-all>");
    process.exit(1);
  }

  if (cmd === "service") {
    if (sub === "install") {
      const remote = loadRemoteConfig(stateDir);
      const oauth = argv.includes("--oauth") || Boolean(remote);
      const publicUrl = getArgValue(argv, "--public-url") ?? remote?.publicUrl;
      const port = parsePortArg(
        getArgValue(argv, "--port") ?? process.env.GEMINI_USE_PORT,
        remote?.port ?? 3847,
        "--port"
      );
      const host = remote?.host ?? (oauth ? "127.0.0.1" : "localhost");
      const msg = await installAutoStartService({
        nodePath: process.execPath,
        entryScriptPath: defaultEntryScriptPath(),
        stateDir,
        publicUrl,
        port,
        host,
        oauth,
      });
      console.log(`[gemini-use] ${msg}`);
      return true;
    }

    if (sub === "uninstall") {
      console.log(`[gemini-use] ${await uninstallAutoStartService(stateDir)}`);
      return true;
    }

    if (sub === "status") {
      console.log(await getAutoStartServiceStatus());
      return true;
    }

    if (sub === "restart") {
      console.log(`[gemini-use] ${await restartAutoStartService()}`);
      return true;
    }

    console.error("Usage: gemini-use service <install|uninstall|status|restart>");
    process.exit(1);
  }

  return false;
}
