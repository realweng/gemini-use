#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadGlobalConfig } from "./config/loader.js";
import { registerProcessCleanupHooks } from "./runtime/process-group.js";
import { createMcpServerForRuntime, createRuntimeCore } from "./server.js";
import { startHttpDaemon } from "./transport/http-server.js";
import { startStdioBridge } from "./transport/stdio-bridge.js";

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
  registerProcessCleanupHooks();
  const mode = resolveMode(process.argv.slice(2));

  if (mode === "bridge") {
    const daemonUrl = process.env.GEMINI_USE_DAEMON_URL ?? "http://localhost:3847/mcp";
    await startStdioBridge({
      daemonUrl,
      authToken: process.env.GEMINI_USE_AUTH_TOKEN,
    });
    return;
  }

  const config = loadGlobalConfig();
  const core = createRuntimeCore(config);
  const { orphanedReconciled, expiredPurged } = await core.taskManager.init();
  const proxyStatuses = await core.mcpProxy.connectAll();
  const proxiedCount = core.mcpProxy.listProxiedTools().length;

  const shutdownAll = async () => {
    await core.mcpProxy.closeAll().catch(() => {});
    await core.taskManager.shutdown().catch(() => {});
  };

  if (mode === "daemon") {
    const daemon = await startHttpDaemon(core);
    const shutdown = () => {
      void daemon
        .close()
        .then(() => shutdownAll())
        .finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    console.error(
      `[${config.serverName}@${config.serverVersion}] HTTP daemon listening at ${daemon.url} (roots: ${core.pathGuard.getAllowedRoots().join(", ")}; reconciled: ${orphanedReconciled}, purged: ${expiredPurged}, proxyServers: ${proxyStatuses.length}, proxiedTools: ${proxiedCount})`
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
