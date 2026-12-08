#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getArgValue, handleCliSubcommand, parsePortArg } from "./cli/remote-commands.js";
import { loadGlobalConfig } from "./config/loader.js";
import { registerProcessCleanupHooks } from "./runtime/process-group.js";
import { createMcpServerForRuntime, createRuntimeCore } from "./server.js";
import { startHttpDaemon } from "./transport/http-server.js";
import { OAuthProvider } from "./transport/oauth-provider.js";
import { loadRemoteConfig } from "./transport/service-manager.js";
import { startStdioBridge } from "./transport/stdio-bridge.js";
import { detectTailscaleFunnel } from "./transport/tailscale.js";

function resolveMode(argv: string[]): "stdio" | "daemon" | "bridge" {
  if (argv.includes("--daemon") || process.env.GEMINI_USE_MODE === "daemon") {
    return "daemon";
  }
  if (
    argv.includes("--bridge") ||
    process.env.GEMINI_USE_MODE === "bridge" ||
    Boolean(process.env.GEMINI_USE_DAEMON_URL)
  ) {
    return "bridge";
  }
  return "stdio";
}

function isOAuthRequested(argv: string[]): boolean {
  if (argv.includes("--oauth")) return true;
  const env = process.env.GEMINI_USE_OAUTH?.trim().toLowerCase();
  return env === "true" || env === "1" || env === "yes";
}

async function resolveOAuthPublicUrl(
  argv: string[],
  stateDir: string,
  port: number
): Promise<string> {
  const explicit = getArgValue(argv, "--public-url") ?? process.env.GEMINI_USE_PUBLIC_URL?.trim();
  if (explicit) return explicit;

  const saved = loadRemoteConfig(stateDir);
  if (saved?.publicUrl) return saved.publicUrl;

  const funnelPort = parsePortArg(getArgValue(argv, "--funnel-port"), 443, "--funnel-port");
  const detected = await detectTailscaleFunnel(port, funnelPort);
  if (detected.publicUrl) {
    return detected.publicUrl;
  }

  throw new Error(
    `OAuth mode requires a public HTTPS URL. Run \`gemini-use remote init\` (for Tailscale Funnel) or pass --public-url <https://...>.\n${detected.diagnostics.join("\n")}`
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (await handleCliSubcommand(argv)) {
    return;
  }

  registerProcessCleanupHooks();
  const mode = resolveMode(argv);

  if (mode === "bridge") {
    const daemonUrl = process.env.GEMINI_USE_DAEMON_URL ?? "http://localhost:3847/mcp";
    await startStdioBridge({
      daemonUrl,
      authToken: process.env.GEMINI_USE_AUTH_TOKEN,
    });
    return;
  }

  const config = loadGlobalConfig();
  const core = createRuntimeCore(config, { isDaemonMode: mode === "daemon" });
  const { orphanedReconciled, expiredPurged } = await core.taskManager.init();
  await core.processRegistry.init();
  const proxyStatuses = await core.mcpProxy.connectAll();
  const proxiedCount = core.mcpProxy.listProxiedTools().length;

  const shutdownAll = async () => {
    await core.mcpProxy.closeAll().catch(() => {});
    await core.processRegistry.shutdown().catch(() => {});
    await core.taskManager.shutdown().catch(() => {});
  };

  if (mode === "daemon") {
    const port = parsePortArg(
      getArgValue(argv, "--port") ?? process.env.GEMINI_USE_PORT,
      3847,
      "--port"
    );
    let oauthProvider: OAuthProvider | undefined;
    let closeFamilyRef: ((familyId: string) => void) | undefined;
    let closeAllRef: (() => void) | undefined;

    if (isOAuthRequested(argv)) {
      const publicUrl = await resolveOAuthPublicUrl(argv, config.runtime.stateDir, port);
      const redirectRaw =
        getArgValue(argv, "--oauth-redirect-uris") ?? process.env.GEMINI_USE_OAUTH_REDIRECT_URIS;
      const allowedRedirectUris = redirectRaw
        ? redirectRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      oauthProvider = new OAuthProvider({
        publicUrl,
        stateDir: config.runtime.stateDir,
        allowedRedirectUris,
        preconfiguredClientId: process.env.GEMINI_USE_OAUTH_CLIENT_ID,
        preconfiguredClientSecret: process.env.GEMINI_USE_OAUTH_CLIENT_SECRET,
        onFamilyRevoked: (fam) => closeFamilyRef?.(fam),
        onAllRevoked: () => closeAllRef?.(),
      });
    }

    const daemon = await startHttpDaemon(core, {
      port,
      oauth: oauthProvider,
      stateDir: config.runtime.stateDir,
    });
    closeFamilyRef = daemon.closeFamilySessions;
    closeAllRef = daemon.closeAllOAuthSessions;

    const shutdown = () => {
      void daemon
        .close()
        .then(() => {
          oauthProvider?.close();
          return shutdownAll();
        })
        .finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    const oauthSummary = oauthProvider
      ? `; oauth: enabled (public=${oauthProvider.mcpResourceUrl}, pairing=CLOSED, ipc=${daemon.adminIpcEndpoint})`
      : "";
    console.error(
      `[${config.serverName}@${config.serverVersion}] HTTP daemon listening at ${daemon.url} (roots: ${core.pathGuard.getAllowedRoots().join(", ")}; reconciled: ${orphanedReconciled}, purged: ${expiredPurged}, proxyServers: ${proxyStatuses.length}, proxiedTools: ${proxiedCount}${oauthSummary})`
    );
    return;
  }

  const server = createMcpServerForRuntime(core);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.stdin.once("end", () => {
    void shutdownAll().finally(() => process.exit(0));
  });

  console.error(
    `[${config.serverName}@${config.serverVersion}] started in stdio mode (roots: ${core.pathGuard.getAllowedRoots().join(", ")}; reconciled: ${orphanedReconciled}, purged: ${expiredPurged}, proxyServers: ${proxyStatuses.length}, proxiedTools: ${proxiedCount})`
  );
}

main().catch((err) => {
  console.error(`[gemini-use] fatal error:`, err);
  process.exit(1);
});
