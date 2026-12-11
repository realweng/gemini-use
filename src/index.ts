#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { handlePermissionsSubcommand } from "./cli/permissions-commands.js";
import {
  getArgValue,
  handleCliSubcommand,
  resolveRuntimeConfig,
} from "./cli/remote-commands.js";
import { loadGlobalConfig } from "./config/loader.js";
import { registerProcessCleanupHooks } from "./runtime/process-group.js";
import { createMcpServerForRuntime, createRuntimeCore } from "./server.js";
import { startHttpDaemon } from "./transport/http-server.js";
import { OAuthProvider } from "./transport/oauth-provider.js";
import { loadRemoteConfig } from "./transport/service-manager.js";
import { startStdioBridge } from "./transport/stdio-bridge.js";
import { checkPortExposedByFunnel } from "./transport/tailscale.js";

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

async function main() {
  const argv = process.argv.slice(2);
  if ((await handlePermissionsSubcommand(argv)) || (await handleCliSubcommand(argv))) {
    return;
  }

  registerProcessCleanupHooks();
  const mode = resolveMode(argv);
  const config = loadGlobalConfig();

  if (mode === "bridge") {
    const daemonUrl =
      process.env.GEMINI_USE_DAEMON_URL ?? `http://127.0.0.1:${config.transport.localPort}/mcp`;
    await startStdioBridge({
      daemonUrl,
      authToken: process.env.GEMINI_USE_AUTH_TOKEN,
    });
    return;
  }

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
    const savedRemote = loadRemoteConfig(config.runtime.stateDir);
    const resolved = resolveRuntimeConfig({
      argv,
      transport: config.transport,
      savedRemote,
    });

    // Fail-closed guard: never bind a non-OAuth HTTP daemon onto a port exposed by Tailscale Funnel
    if (!resolved.oauth && process.env.GEMINI_USE_SKIP_FUNNEL_CHECK !== "1") {
      const exposure = await checkPortExposedByFunnel(resolved.port, savedRemote?.tailscaleBin);
      if (exposure.status === "active") {
        await shutdownAll();
        throw new Error(
          `Refusing to start unauthenticated local daemon on port ${resolved.port}: Tailscale Funnel is currently exposing this port on external port(s) [${exposure.exposedPorts.join(", ")}]. ` +
            "Run `gemini-use remote disable`, start with `--oauth`, or choose a different local port."
        );
      }
      if (exposure.status === "error") {
        await shutdownAll();
        throw new Error(
          `Refusing to start unauthenticated local daemon on port ${resolved.port}: failed to verify Tailscale Funnel exposure (${exposure.detail ?? "unknown error"}). ` +
            "Verify Tailscale status, or set GEMINI_USE_SKIP_FUNNEL_CHECK=1 if you are certain Funnel is not exposing this port."
        );
      }
    }

    let oauthProvider: OAuthProvider | undefined;
    let closeFamilyRef: ((familyId: string) => void) | undefined;
    let closeAllRef: (() => void) | undefined;

    if (resolved.oauth) {
      if (!resolved.publicUrl) {
        await shutdownAll();
        throw new Error(
          "OAuth mode requires a public HTTPS URL. Run `gemini-use remote init` or pass --public-url <https://...>."
        );
      }
      const redirectRaw =
        getArgValue(argv, "--oauth-redirect-uris") ?? process.env.GEMINI_USE_OAUTH_REDIRECT_URIS;
      const allowedRedirectUris = redirectRaw
        ? redirectRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      oauthProvider = new OAuthProvider({
        publicUrl: resolved.publicUrl,
        stateDir: config.runtime.stateDir,
        allowedRedirectUris,
        preconfiguredClientId: process.env.GEMINI_USE_OAUTH_CLIENT_ID,
        preconfiguredClientSecret: process.env.GEMINI_USE_OAUTH_CLIENT_SECRET,
        onFamilyRevoked: (fam) => closeFamilyRef?.(fam),
        onAllRevoked: () => closeAllRef?.(),
      });
    }

    const daemon = await startHttpDaemon(core, {
      host: resolved.host,
      port: resolved.port,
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
