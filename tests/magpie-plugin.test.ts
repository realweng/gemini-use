import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, GlobalConfigSchema } from "../src/config/schema.js";
import {
  classifyTailscaleIssue,
  clearPairingGuideFile,
  openTailscaleSetupGuideInBrowser,
} from "../src/magpie/browser-guide.js";
import {
  probeLocalHealthSnapshot,
  writeLiveStatusScript,
} from "../src/magpie/live-status.js";
import {
  handleManagedCleanupTrigger,
  handleManagedPairTrigger,
  handleManagedRevokeTrigger,
  reconcileManagedTailscaleService,
  resetManagedServiceTestState,
} from "../src/magpie/managed-service.js";
import * as pluginModule from "../src/magpie/plugin.js";
import {
  cleanupHistoricalData,
  inspectLocalStorage,
  readToolAuditSnapshot,
} from "../src/magpie/storage-audit.js";
import {
  clearTailscaleGuardCache,
  isTailscaleHttpsUrl,
  verifyTailscaleRemoteReady,
} from "../src/magpie/tailscale-guard.js";
import { createRuntimeCore } from "../src/server.js";
import { startHttpDaemon } from "../src/transport/http-server.js";
import { OAuthProvider } from "../src/transport/oauth-provider.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("Magpie plugin compatibility & Tailscale-only guard", () => {
  it("exports strictly default { id, server } with no top-level helper functions", () => {
    const exportedFunctions = Object.entries(pluginModule).filter(
      ([key, val]) => key !== "default" && typeof val === "function"
    );
    expect(exportedFunctions).toEqual([]);
    expect(pluginModule.default).toBeDefined();
    expect(pluginModule.default.id).toBe("gemini-use");
    expect(typeof pluginModule.default.server).toBe("function");
  });

  it("declares valid Magpie manifest, dual exports, and Tailscale-only onboarding page in package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      main: string;
      exports: Record<string, string>;
      magpie: {
        name: string;
        icon: string;
        summary: { en: string; zh: string };
        options: {
          launchMode: "managed" | "manual";
          autoStart: boolean;
          funnelPort: number;
          remotePort: number;
          readOnlyMode: boolean;
        };
        page: { title: string; file: string; icon: string; service?: string };
      };
    };

    expect(pkg.main).toBe("dist/index.js");
    expect(pkg.exports["."]).toBe("./dist/index.js");
    expect(pkg.exports["./server"]).toBe("./src/magpie/plugin.ts");
    expect(pkg.magpie.name).toBe("Gemini Use");
    expect(pkg.magpie.summary.en.length).toBeLessThanOrEqual(300);
    expect(pkg.magpie.summary.zh.length).toBeLessThanOrEqual(300);
    expect(pkg.magpie.options).toEqual({
      launchMode: "managed",
      autoStart: true,
      funnelPort: 443,
      remotePort: 3847,
      readOnlyMode: false,
    });
    expect(pkg.magpie.page.service).toBe("http://127.0.0.1:3847");
    expect(fs.existsSync(path.join(REPO_ROOT, pkg.magpie.page.file))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, pkg.magpie.page.icon))).toBe(true);
  });

  it("enforces CSP compliance on magpie/page/* and defaults to Magpie sandbox with live status", () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, "magpie/page/index.html"), "utf8");
    const js = fs.readFileSync(path.join(REPO_ROOT, "magpie/page/app.js"), "utf8");

    expect(html).toContain('<script src="_magpie/bridge.js"></script>');
    expect(html).toContain('<script src="app.js" defer></script>');
    const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
    expect(scriptTags.length).toBe(2);
    for (const tag of scriptTags) {
      expect(tag).toMatch(/\bsrc=/i);
    }
    expect(js).toContain("live-status.js?t=");
    expect(js).not.toMatch(/\bfetch\s*\(/i);
    expect(js).not.toMatch(/\bWebSocket\b/);
    expect(js).not.toMatch(/\bXMLHttpRequest\b/);
    expect(html).not.toContain('id="mode-managed-btn"');
    expect(html).not.toContain('id="mode-manual-btn"');
    expect(html).toContain('id="panel-status"');
    expect(html).toContain('id="status-service"');
    expect(html).toContain('id="status-oauth"');
    expect(html).toContain('id="status-pairing"');
    expect(html).toContain('id="status-mcp"');
    expect(html).toContain('id="btn-refresh-status"');
    expect(html).toContain('id="live-mcp-url"');
    expect(html).toContain('id="opt-autostart"');
    expect(html).toContain('id="opt-manual-mode"');
    expect(html).toContain('id="btn-pair-now"');
    expect(html).toContain('id="btn-revoke-pair"');
    expect(html).toContain('id="btn-revoke-only"');
    expect(html).toContain('id="ts-install-box"');
    expect(html).toContain('id="panel-managed"');
    expect(html).toContain('id="panel-audit"');
    expect(html).toContain('id="audit-tbody"');
    expect(html).toContain('id="audit-pagination"');
    expect(html).toContain('id="audit-page-size"');
    expect(html).toContain('id="btn-audit-prev"');
    expect(html).toContain('id="btn-audit-next"');
    expect(html).toContain('id="panel-storage"');
    expect(html).toContain('id="btn-cleanup-all"');
    expect(html).toContain('id="btn-cleanup-audit"');
    expect(html).toContain('id="btn-cleanup-db"');
    expect(html).toContain('id="panel-manual"');
    expect(js).not.toMatch(/\.innerHTML\s*=/);
    expect(html).not.toContain("--local");
    expect(html).not.toContain("--bridge");
    expect(js).not.toContain("--local");
    expect(js).not.toContain("--bridge");
  });

  it("exposes non-secret pairing & MCP status on direct local /health while keeping proxied /health minimal", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gu-magpie-health-"));
    const stateDir = path.join(tmpDir, "state");
    const config = GlobalConfigSchema.parse({
      runtime: { stateDir },
      security: { allowedRoots: [tmpDir] },
      skills: { roots: [] },
      providers: {},
    });
    const core = createRuntimeCore(config, { isDaemonMode: true });
    const oauth = new OAuthProvider({
      publicUrl: "https://mac.tail1234.ts.net",
      stateDir,
    });
    let daemon: Awaited<ReturnType<typeof startHttpDaemon>> | null = null;
    try {
      daemon = await startHttpDaemon(core, {
        host: "127.0.0.1",
        port: 0,
        oauth,
        stateDir,
      });
      const baseUrl = daemon.url.replace(/\/mcp$/, "");

      const localRes = await fetch(`${baseUrl}/health`);
      expect(localRes.status).toBe(200);
      expect(localRes.headers.get("access-control-allow-origin")).toBe("*");
      const localBody = (await localRes.json()) as {
        ok: boolean;
        authMode: string;
        mcpUrl: string;
        pairing: { state: string; expiresAt: number | null; remainingSec: number } | null;
        pairedClients: number;
        activeTokenFamilies: number;
        activeSessions: number;
      };
      expect(localBody.ok).toBe(true);
      expect(localBody.authMode).toBe("oauth");
      expect(localBody.mcpUrl).toBe("https://mac.tail1234.ts.net/mcp");
      expect(localBody.pairing?.state).toBe("CLOSED");
      expect(localBody.pairedClients).toBe(0);
      expect(localBody.activeTokenFamilies).toBe(0);
      expect(localBody.activeSessions).toBe(0);

      // Opening pairing window must surface OPEN + remainingSec without leaking passcode
      const { passcode } = oauth.openPairingWindow(300);
      const openRes = await fetch(`${baseUrl}/health`);
      const openText = await openRes.text();
      expect(openText).not.toContain(passcode);
      const openBody = JSON.parse(openText) as {
        pairing: { state: string; expiresAt: number | null; remainingSec: number } | null;
      };
      expect(openBody.pairing?.state).toBe("OPEN");
      expect(openBody.pairing?.remainingSec).toBeGreaterThan(0);

      const proxiedRes = await fetch(`${baseUrl}/health`, {
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      expect(proxiedRes.status).toBe(200);
      expect(proxiedRes.headers.get("access-control-allow-origin")).toBeNull();
      const proxiedBody = (await proxiedRes.json()) as Record<string, unknown>;
      expect(proxiedBody).toEqual({ ok: true });
    } finally {
      if (daemon) await daemon.close();
      oauth.close();
      await core.processRegistry.shutdown();
      await core.taskManager.shutdown();
      await core.mcpProxy.closeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports managed auto-start reconcile and fresh-window pair trigger notifications", async () => {
    resetManagedServiceTestState();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gu-magpie-managed-"));
    try {
      const manualNoop = await reconcileManagedTailscaleService({
        config: DEFAULT_CONFIG,
        stateDir: tmpDir,
        launchMode: "manual",
        autoStart: true,
        remotePort: 3847,
        funnelPort: 443,
        readOnlyMode: false,
      });
      expect(manualNoop.action).toBe("noop");

      const disabledNoop = await reconcileManagedTailscaleService({
        config: DEFAULT_CONFIG,
        stateDir: tmpDir,
        launchMode: "managed",
        autoStart: false,
        remotePort: 3847,
        funnelPort: 443,
        readOnlyMode: false,
      });
      expect(disabledNoop.action).toBe("noop");

      const reused = await reconcileManagedTailscaleService({
        config: DEFAULT_CONFIG,
        stateDir: tmpDir,
        launchMode: "managed",
        autoStart: true,
        remotePort: 3847,
        funnelPort: 443,
        readOnlyMode: false,
        deps: {
          guardDeps: {
            loadRemoteConfig: () => ({
              publicUrl: "https://mac.tail1234.ts.net",
              host: "127.0.0.1",
              port: 3847,
              funnelPort: 443,
              mode: "tailscale",
              updatedAt: new Date().toISOString(),
            }),
            checkHealth: async () => ({ ok: true, authMode: "oauth" }),
            checkFunnel: async () => ({ status: "active", exposedPorts: [443] }),
          },
        },
      });
      expect(reused.action).toBe("reused");
      expect(reused.mcpUrl).toBe("https://mac.tail1234.ts.net/mcp");

      const notices: Array<{ title: string; subtitle: string; body: string }> = [];
      const baseNow = 1_700_000_000_000;

      // Stale trigger (> 60s old) must be ignored to avoid spurious pairing on Magpie restart
      const stale = await handleManagedPairTrigger({
        stateDir: tmpDir,
        pairTriggerAt: baseNow - 120_000,
        deps: {
          now: () => baseNow,
          notify: (p) => notices.push(p),
        },
      });
      expect(stale.triggered).toBe(false);
      expect(stale.reason).toBe("stale_trigger_ignored");
      expect(notices).toHaveLength(0);

      const openedTargets: string[] = [];
      const copiedTexts: string[] = [];
      const browserDeps = {
        openTarget: (target: string) => {
          openedTargets.push(target);
        },
        copyClipboard: (text: string) => {
          copiedTexts.push(text);
          return true;
        },
      };

      // Fresh trigger opens browser pairing guide, copies MCP URL, and dispatches desktop notification
      const freshTs = baseNow - 5_000;
      const fresh = await handleManagedPairTrigger({
        stateDir: tmpDir,
        pairTriggerAt: freshTs,
        deps: {
          now: () => baseNow,
          notify: (p) => notices.push(p),
          browserDeps,
          openPairing: async () => ({
            ok: true,
            mcpUrl: "https://mac.tail1234.ts.net/mcp",
            passcode: "ABCD-1234",
          }),
        },
      });
      expect(fresh.triggered).toBe(true);
      expect(fresh.ok).toBe(true);
      expect(fresh.passcode).toBe("ABCD-1234");
      expect(notices).toHaveLength(1);
      expect(notices[0].subtitle).toContain("ABCD-1234");

      // Duplicate trigger with same timestamp must not re-fire
      const dup = await handleManagedPairTrigger({
        stateDir: tmpDir,
        pairTriggerAt: freshTs,
        deps: {
          now: () => baseNow,
          notify: (p) => notices.push(p),
        },
      });
      expect(dup.triggered).toBe(false);
      expect(notices).toHaveLength(1);

      // Stale revoke trigger (> 60s old) must be ignored
      const staleRevoke = await handleManagedRevokeTrigger({
        stateDir: tmpDir,
        revokeTriggerAt: baseNow - 120_000,
        revokeReopenPair: true,
        deps: {
          now: () => baseNow,
          notify: (p) => notices.push(p),
        },
      });
      expect(staleRevoke.triggered).toBe(false);
      expect(staleRevoke.reason).toBe("stale_trigger_ignored");
      expect(notices).toHaveLength(1);

      // Fresh revoke + re-pair trigger revokes and dispatches desktop notification with new passcode
      const revokeTs = baseNow - 3_000;
      const freshRevoke = await handleManagedRevokeTrigger({
        stateDir: tmpDir,
        revokeTriggerAt: revokeTs,
        revokeReopenPair: true,
        deps: {
          now: () => baseNow,
          notify: (p) => notices.push(p),
          browserDeps,
          revokeOAuth: async () => ({
            ok: true,
            revokedTokens: 2,
            revokedClients: 1,
            reopenedPairing: true,
            mcpUrl: reused.mcpUrl,
            passcode: "WXYZ-9876",
          }),
        },
      });
      expect(freshRevoke.triggered).toBe(true);
      expect(freshRevoke.ok).toBe(true);
      expect(freshRevoke.reopenedPairing).toBe(true);
      expect(freshRevoke.passcode).toBe("WXYZ-9876");
      expect(notices).toHaveLength(2);
      expect(notices[1].subtitle).toContain("WXYZ-9876");
      expect(copiedTexts).toHaveLength(2);
      expect(openedTargets).toHaveLength(2);
      const revokeGuideHtml = fs.readFileSync(openedTargets[1], "utf8");
      expect(revokeGuideHtml).toContain("WXYZ-9876");
      expect(revokeGuideHtml).toContain("已取消全部旧 OAuth 认证");

      clearPairingGuideFile(tmpDir);
      expect(fs.existsSync(openedTargets[1])).toBe(false);

      expect(
        classifyTailscaleIssue({
          binaryPath: null,
          hasNode: false,
          diagnostics: ["Tailscale CLI not found (ENOENT)"],
        })
      ).toBe("not_installed");
      const setupGuide = openTailscaleSetupGuideInBrowser(
        tmpDir,
        {
          issue: "not_installed",
          summary: "Tailscale CLI not found",
          diagnostics: ["Tailscale CLI not found"],
        },
        browserDeps
      );
      expect(setupGuide.openedBrowser).toBe(true);
      const setupHtml = fs.readFileSync(setupGuide.filePath, "utf8");
      expect(setupHtml).toContain("brew install --cask tailscale");
      expect(setupHtml).toContain("winget install Tailscale.Tailscale");

      // Duplicate revoke trigger must not re-fire (even across a simulated Bun host restart!)
      resetManagedServiceTestState();
      const dupRevoke = await handleManagedRevokeTrigger({
        stateDir: tmpDir,
        revokeTriggerAt: revokeTs,
        revokeReopenPair: true,
        deps: {
          now: () => baseNow,
          notify: (p) => notices.push(p),
          browserDeps,
        },
      });
      expect(dupRevoke.triggered).toBe(false);
      expect(dupRevoke.reason).toBe("already_handled");
      expect(notices).toHaveLength(2);
      expect(openedTargets).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates Tailscale HTTPS URLs strictly", () => {
    expect(isTailscaleHttpsUrl("https://mac.tail1234.ts.net")).toBe(true);
    expect(isTailscaleHttpsUrl("https://mac.tail1234.ts.net:8443")).toBe(true);
    expect(isTailscaleHttpsUrl("http://mac.tail1234.ts.net")).toBe(false);
    expect(isTailscaleHttpsUrl("https://mcp.example.com")).toBe(false);
    expect(isTailscaleHttpsUrl("http://127.0.0.1:3847")).toBe(false);
  });

  it("fails closed when remote.json is absent, non-tailscale, daemon offline, or Funnel inactive", async () => {
    clearTailscaleGuardCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gu-magpie-test-"));
    try {
      const missing = await verifyTailscaleRemoteReady(tmpDir, {
        deps: { loadRemoteConfig: () => null },
      });
      expect(missing.ready).toBe(false);
      if (!missing.ready) expect(missing.code).toBe("TAILSCALE_NOT_CONFIGURED");

      const customMode = await verifyTailscaleRemoteReady(tmpDir, {
        deps: {
          loadRemoteConfig: () => ({
            publicUrl: "https://mcp.example.com",
            host: "127.0.0.1",
            port: 3847,
            mode: "custom",
            updatedAt: new Date().toISOString(),
          }),
        },
      });
      expect(customMode.ready).toBe(false);
      if (!customMode.ready) expect(customMode.code).toBe("NON_TAILSCALE_MODE");

      const daemonOffline = await verifyTailscaleRemoteReady(tmpDir, {
        deps: {
          loadRemoteConfig: () => ({
            publicUrl: "https://mac.tail1234.ts.net",
            host: "127.0.0.1",
            port: 3847,
            funnelPort: 443,
            mode: "tailscale",
            updatedAt: new Date().toISOString(),
          }),
          checkHealth: async () => ({ ok: false, detail: "ECONNREFUSED" }),
        },
      });
      expect(daemonOffline.ready).toBe(false);
      if (!daemonOffline.ready) expect(daemonOffline.code).toBe("OAUTH_DAEMON_NOT_READY");

      const funnelOff = await verifyTailscaleRemoteReady(tmpDir, {
        deps: {
          loadRemoteConfig: () => ({
            publicUrl: "https://mac.tail1234.ts.net",
            host: "127.0.0.1",
            port: 3847,
            funnelPort: 443,
            mode: "tailscale",
            updatedAt: new Date().toISOString(),
          }),
          checkHealth: async () => ({ ok: true, authMode: "oauth" }),
          checkFunnel: async () => ({ status: "inactive", exposedPorts: [] }),
        },
      });
      expect(funnelOff.ready).toBe(false);
      if (!funnelOff.ready) expect(funnelOff.code).toBe("FUNNEL_INACTIVE");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks read/write/oauth_pair fail-closed when Tailscale is unconfigured and allows describe + monotonic readOnlyMode when ready", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gu-magpie-plugin-"));
    try {
      const unconfiguredFactory = pluginModule._internal.createMagpiePlugin({
        stateDirOverride: tmpDir,
        disableBackgroundReconcile: true,
        guardDeps: { loadRemoteConfig: () => null },
      });
      const hooks1 = await unconfiguredFactory({}, { readOnlyMode: false });
      expect(Object.keys(hooks1.tool).sort()).toEqual([
        "oauth_pair",
        "oauth_revoke",
        "read",
        "remote_status",
        "write",
      ]);

      const readDenied = JSON.parse(await hooks1.tool.read.execute({ action: "describe" })) as {
        ok: boolean;
        code: string;
      };
      expect(readDenied.ok).toBe(false);
      expect(readDenied.code).toBe("TAILSCALE_NOT_CONFIGURED");

      const pairDenied = JSON.parse(await hooks1.tool.oauth_pair.execute({})) as {
        ok: boolean;
        error: string;
      };
      expect(pairDenied.ok).toBe(false);
      expect(pairDenied.error).toBe("TAILSCALE_NOT_CONFIGURED");

      const revokeDenied = JSON.parse(await hooks1.tool.oauth_revoke.execute({})) as {
        ok: boolean;
        error: string;
      };
      expect(revokeDenied.ok).toBe(false);
      expect(revokeDenied.error).toBe("TAILSCALE_NOT_CONFIGURED");

      const statusRes = JSON.parse(await hooks1.tool.remote_status.execute({})) as {
        mode: string;
        pluginOptions: { launchMode: string; autoStart: boolean };
        guard: { ready: boolean; code: string };
      };
      expect(statusRes.mode).toBe("tailscale-only");
      expect(statusRes.pluginOptions.launchMode).toBe("managed");
      expect(statusRes.pluginOptions.autoStart).toBe(true);
      expect(statusRes.guard.ready).toBe(false);
      expect(statusRes.guard.code).toBe("TAILSCALE_NOT_CONFIGURED");

      const hooksDisabledAutoStart = await unconfiguredFactory({}, { autoStart: false });
      const disabledStatus = JSON.parse(
        await hooksDisabledAutoStart.tool.remote_status.execute({})
      ) as {
        pluginOptions: { autoStart: boolean };
      };
      expect(disabledStatus.pluginOptions.autoStart).toBe(false);

      const readyFactory = pluginModule._internal.createMagpiePlugin({
        stateDirOverride: tmpDir,
        disableBackgroundReconcile: true,
        guardDeps: {
          loadRemoteConfig: () => ({
            publicUrl: "https://mac.tail1234.ts.net",
            host: "127.0.0.1",
            port: 3847,
            funnelPort: 443,
            mode: "tailscale",
            updatedAt: new Date().toISOString(),
          }),
          checkHealth: async () => ({ ok: true, authMode: "oauth" }),
          checkFunnel: async () => ({ status: "active", exposedPorts: [443] }),
        },
      });
      const hooks2 = await readyFactory({}, { readOnlyMode: true });
      const desc = JSON.parse(await hooks2.tool.read.execute({ action: "describe" })) as {
        actions: Array<{ action: string }>;
      };
      expect(Array.isArray(desc.actions)).toBe(true);
      expect(desc.actions.some((a) => a.action === "fs_read")).toBe(true);

      const writeBlocked = JSON.parse(
        await hooks2.tool.write.execute({
          action: "shell_exec",
          params: { command: "echo hi" },
        })
      ) as { ok: boolean; code: string; details?: { reasonCode?: string } };
      expect(writeBlocked.ok).toBe(false);
      expect(writeBlocked.code).toBe("PERMISSION_DENIED");
      expect(writeBlocked.details?.reasonCode).toBe("READ_ONLY_MODE");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes CSP-safe live-status.js snapshots with OAuth authorization and MCP session status", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gu-magpie-live-status-"));
    try {
      const mockFetch = (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            version: "0.10.1",
            authMode: "oauth",
            publicUrl: "https://mac.tail1234.ts.net",
            mcpUrl: "https://mac.tail1234.ts.net/mcp",
            pairing: { state: "CLOSED", expiresAt: null, remainingSec: 0 },
            pairedClients: 2,
            activeTokenFamilies: 2,
            clientNames: ["Google", "Google"],
            lastOAuthError: null,
            activeSessions: 3,
            activeTasks: 1,
            activeProcesses: 0,
            readOnlyMode: false,
            daemon_mode: "launchagent",
            keychain_access: true,
            passcode: "SECRET-SHOULD-NOT-LEAK",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as unknown as typeof fetch;

      const snapshot = await probeLocalHealthSnapshot(3847, mockFetch);
      expect(snapshot.service.ok).toBe(true);
      expect(snapshot.oauth.authorized).toBe(true);
      expect(snapshot.oauth.pairedClients).toBe(2);
      expect(snapshot.oauth.activeTokenFamilies).toBe(2);
      expect(snapshot.oauth.clientNames).toEqual(["Google"]);
      expect(snapshot.mcp.connected).toBe(true);
      expect(snapshot.mcp.activeSessions).toBe(3);
      expect(snapshot.mcp.mcpUrl).toBe("https://mac.tail1234.ts.net/mcp");

      const outFile = path.join(tmpDir, "live-status.js");
      expect(writeLiveStatusScript(snapshot, outFile)).toBe(true);
      const written = fs.readFileSync(outFile, "utf8");
      expect(written).toContain("window.__GEMINI_USE_LIVE_STATUS__ = ");
      expect(written).not.toContain("SECRET-SHOULD-NOT-LEAK");

      const offlineSnapshot = await probeLocalHealthSnapshot(3847, (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch);
      expect(offlineSnapshot.service.ok).toBe(false);
      expect(offlineSnapshot.oauth.authorized).toBe(false);
      expect(offlineSnapshot.mcp.connected).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads tool audit snapshots, inspects local DB storage, and safely cleans only historical data", async () => {
    resetManagedServiceTestState();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gu-magpie-storage-audit-"));
    try {
      const logsDir = path.join(tmpDir, "logs");
      const runDir = path.join(tmpDir, "run");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      const remoteJsonPath = path.join(tmpDir, "remote.json");
      fs.writeFileSync(remoteJsonPath, JSON.stringify({ mode: "tailscale" }), "utf8");

      const nowIso = new Date().toISOString();
      const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
      const auditPath = path.join(logsDir, "tool-audit.jsonl");
      fs.writeFileSync(
        auditPath,
        [
          JSON.stringify({ ts: oldIso, entryTool: "gemini_use_read", action: "fs_read", tier: "read", decision: "allow", durationMs: 12, isError: false }),
          JSON.stringify({ ts: nowIso, entryTool: "gemini_use_write", action: "shell_exec", tier: "write", decision: "allow", durationMs: 150, isError: true }),
          JSON.stringify({ ts: nowIso, entryTool: "gemini_use_write", action: "shell_exec", tier: "write", decision: "deny", reasonCode: "READ_ONLY_MODE", durationMs: 2, isError: false }),
        ].join("\n") + "\n",
        "utf8"
      );
      fs.writeFileSync(path.join(logsDir, "tool-audit.jsonl.1"), "rotated-old-audit\n".repeat(20), "utf8");

      const activeTaskLog = path.join(logsDir, "task-running.log");
      const finishedTaskLog = path.join(logsDir, "task-done.log");
      const orphanLog = path.join(logsDir, "orphan.log");
      fs.writeFileSync(activeTaskLog, "active-log-data", "utf8");
      fs.writeFileSync(finishedTaskLog, "finished-log-data".repeat(50), "utf8");
      fs.writeFileSync(orphanLog, "orphan-log-data".repeat(50), "utf8");

      const tasksDbPath = path.join(tmpDir, "tasks.db");
      const tasksDb = new DatabaseSync(tasksDbPath);
      tasksDb.exec(`
        CREATE TABLE tasks (task_id TEXT PRIMARY KEY, status TEXT, log_path TEXT);
        CREATE TABLE processes (id TEXT PRIMARY KEY, status TEXT, log_path TEXT);
        CREATE TABLE shell_sessions (id TEXT PRIMARY KEY);
      `);
      tasksDb.prepare("INSERT INTO tasks VALUES (?, ?, ?)").run("t-run", "running", activeTaskLog);
      tasksDb.prepare("INSERT INTO tasks VALUES (?, ?, ?)").run("t-done", "completed", finishedTaskLog);
      tasksDb.prepare("INSERT INTO processes VALUES (?, ?, ?)").run("p-run", "running", null);
      tasksDb.prepare("INSERT INTO processes VALUES (?, ?, ?)").run("p-stop", "stopped", null);
      tasksDb.close();

      const oauthDbPath = path.join(tmpDir, "oauth.db");
      const oauthDb = new DatabaseSync(oauthDbPath);
      oauthDb.exec(`
        CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, revoked_at INTEGER);
        CREATE TABLE oauth_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT, expires_at INTEGER, revoked_at INTEGER);
        CREATE TABLE oauth_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, event_type TEXT);
      `);
      const now = Date.now();
      const oldTs = now - 48 * 3600 * 1000;
      oauthDb.prepare("INSERT INTO oauth_clients VALUES (?, ?)").run("cli-active", null);
      oauthDb.prepare("INSERT INTO oauth_clients VALUES (?, ?)").run("cli-revoked", oldTs);
      oauthDb.prepare("INSERT INTO oauth_tokens VALUES (?, ?, ?, ?)").run("tok-active", "cli-active", now + 3600_000, null);
      oauthDb.prepare("INSERT INTO oauth_tokens VALUES (?, ?, ?, ?)").run("tok-expired", "cli-revoked", oldTs, oldTs);
      oauthDb.prepare("INSERT INTO oauth_audit_log (ts, event_type) VALUES (?, ?)").run(oldTs, "token_issued");
      oauthDb.prepare("INSERT INTO oauth_audit_log (ts, event_type) VALUES (?, ?)").run(now, "token_refreshed");
      oauthDb.close();

      const auditSnap = readToolAuditSnapshot(tmpDir, 20);
      expect(auditSnap.auditLogExists).toBe(true);
      expect(auditSnap.totalParsed).toBe(3);
      expect(auditSnap.last24hCalls).toBe(2);
      expect(auditSnap.readCalls).toBe(1);
      expect(auditSnap.writeCalls).toBe(2);
      expect(auditSnap.deniedCalls).toBe(1);
      expect(auditSnap.errorCalls).toBe(1);
      expect(auditSnap.topActions[0].action).toBe("shell_exec");
      expect(auditSnap.topActions[0].count).toBe(2);
      expect(auditSnap.recent[0].decision).toBe("deny");

      const storageBefore = inspectLocalStorage(tmpDir);
      expect(storageBefore.totalBytes).toBeGreaterThan(0);
      expect(storageBefore.cleanableBytes).toBeGreaterThan(0);
      expect(storageBefore.counts.runningTasks).toBe(1);
      expect(storageBefore.counts.finishedTasks).toBe(1);
      expect(storageBefore.counts.runningProcesses).toBe(1);
      expect(storageBefore.counts.stoppedProcesses).toBe(1);
      expect(storageBefore.counts.activeOAuthClients).toBe(1);
      expect(storageBefore.counts.revokedOAuthClients).toBe(1);
      expect(storageBefore.counts.cleanableLogFiles).toBe(2);

      const notices: Array<{ title: string; subtitle: string; body: string }> = [];
      const baseNow = 1_700_000_500_000;
      const staleCleanup = await handleManagedCleanupTrigger({
        stateDir: tmpDir,
        cleanupTriggerAt: baseNow - 120_000,
        cleanupScope: "all",
        deps: { now: () => baseNow, notify: (p) => notices.push(p) },
      });
      expect(staleCleanup.triggered).toBe(false);
      expect(staleCleanup.reason).toBe("stale_trigger_ignored");

      const triggerTs = baseNow - 2_000;
      const freshCleanup = await handleManagedCleanupTrigger({
        stateDir: tmpDir,
        cleanupTriggerAt: triggerTs,
        cleanupScope: "all",
        deps: { now: () => baseNow, notify: (p) => notices.push(p) },
      });
      expect(freshCleanup.triggered).toBe(true);
      expect(freshCleanup.result?.ok).toBe(true);
      expect(freshCleanup.result?.deletedTasks).toBe(1);
      expect(freshCleanup.result?.deletedProcesses).toBe(1);
      expect(freshCleanup.result?.deletedLogFiles).toBe(2);
      expect(freshCleanup.result?.prunedOAuthRows).toBe(4);
      expect(notices).toHaveLength(1);

      resetManagedServiceTestState();
      const dupCleanup = await handleManagedCleanupTrigger({
        stateDir: tmpDir,
        cleanupTriggerAt: triggerTs,
        cleanupScope: "all",
        deps: { now: () => baseNow, notify: (p) => notices.push(p) },
      });
      expect(dupCleanup.triggered).toBe(false);
      expect(dupCleanup.reason).toBe("already_handled");
      expect(notices).toHaveLength(1);

      expect(fs.existsSync(remoteJsonPath)).toBe(true);
      expect(fs.existsSync(activeTaskLog)).toBe(true);
      expect(fs.existsSync(finishedTaskLog)).toBe(false);
      expect(fs.existsSync(orphanLog)).toBe(false);
      expect(fs.existsSync(path.join(logsDir, "tool-audit.jsonl.1"))).toBe(false);
      expect(fs.statSync(auditPath).size).toBe(0);

      const storageAfter = inspectLocalStorage(tmpDir);
      expect(storageAfter.counts.runningTasks).toBe(1);
      expect(storageAfter.counts.finishedTasks).toBe(0);
      expect(storageAfter.counts.runningProcesses).toBe(1);
      expect(storageAfter.counts.stoppedProcesses).toBe(0);
      expect(storageAfter.counts.activeOAuthClients).toBe(1);
      expect(storageAfter.counts.revokedOAuthClients).toBe(0);
      expect(storageAfter.counts.activeOAuthTokens).toBe(1);
      expect(storageAfter.counts.oauthAuditRows).toBe(0);
      expect(storageAfter.counts.cleanableLogFiles).toBe(0);

      const noopCleanup = cleanupHistoricalData(tmpDir, "all");
      expect(noopCleanup.ok).toBe(true);
      expect(noopCleanup.deletedTasks).toBe(0);
      expect(noopCleanup.prunedOAuthRows).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
