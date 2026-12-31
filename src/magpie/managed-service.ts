import fs from "node:fs";
import path from "node:path";
import { resolveGlobalConfigPath } from "../config/loader.js";
import { setMcpServerEnabledInConfigFile } from "../config/mcp-servers-store.js";
import type { GlobalConfig } from "../config/schema.js";
import type { RedactedDownstreamServerSummary } from "../mcp-proxy/hub.js";
import { sendDesktopNotification, type NotificationPayload } from "../runtime/notify.js";
import { createRuntimeCore } from "../server.js";
import { callAdminIpc } from "../transport/admin-ipc.js";
import { startHttpDaemon } from "../transport/http-server.js";
import { hardenPermissions } from "../transport/oauth-crypto.js";
import { OAuthProvider } from "../transport/oauth-provider.js";
import { loadRemoteConfig, saveRemoteConfig } from "../transport/service-manager.js";
import {
  detectTailscaleFunnel,
  enableTailscaleFunnel,
  formatTailscalePublicUrl,
} from "../transport/tailscale.js";
import {
  classifyTailscaleIssue,
  clearPairingGuideFile,
  openPairingGuideInBrowser,
  openTailscaleSetupGuideInBrowser,
  type BrowserGuideDeps,
} from "./browser-guide.js";
import type { McpActionFeedback } from "./live-status.js";
import {
  defaultVerifyDaemonConfigPath,
  openMcpEditorInBrowser,
  stopSharedMcpEditorServer,
  type McpMutationResult,
} from "./mcp-editor-server.js";
import {
  cleanupHistoricalData,
  type CleanupResult,
  type CleanupScope,
} from "./storage-audit.js";
import {
  clearTailscaleGuardCache,
  openTailscalePairing,
  revokeTailscaleOAuth,
  verifyTailscaleRemoteReady,
  type TailscaleGuardDeps,
} from "./tailscale-guard.js";

export interface ManagedReconcileResult {
  action: "noop" | "stopped" | "reused" | "started" | "approval_required" | "failed";
  mcpUrl?: string;
  approvalUrl?: string;
  reason?: string;
}

export interface ManagedServiceDeps {
  guardDeps?: TailscaleGuardDeps;
  browserDeps?: BrowserGuideDeps;
  notify?: (payload: NotificationPayload) => void;
  now?: () => number;
  openPairing?: (stateDir: string, ttlSec?: number) => Promise<Record<string, unknown>>;
  revokeOAuth?: (
    stateDir: string,
    opts: { reopenPairing?: boolean; ttlSec?: number }
  ) => Promise<Record<string, unknown>>;
  cleanupHistory?: (stateDir: string, scope: CleanupScope) => CleanupResult;
}

interface OwnedDaemonState {
  daemon: Awaited<ReturnType<typeof startHttpDaemon>>;
  oauth: OAuthProvider;
  port: number;
  funnelPort: number;
  shutdownCore: () => Promise<void>;
}

const PAIR_TRIGGER_FRESH_WINDOW_MS = 60_000;
const TRIGGER_LOCK_TTL_MS = 5 * 60_000;

let ownedDaemon: OwnedDaemonState | null = null;
let lastHandledPairTriggerAt = 0;
let lastHandledRevokeTriggerAt = 0;
let lastHandledCleanupTriggerAt = 0;
let lastHandledMcpTriggerAt = 0;
let exitHookRegistered = false;

export function resetManagedServiceTestState(): void {
  lastHandledPairTriggerAt = 0;
  lastHandledRevokeTriggerAt = 0;
  lastHandledCleanupTriggerAt = 0;
  lastHandledMcpTriggerAt = 0;
}

/**
 * OS-atomic cross-process deduplication so Magpie plugin host restarts or
 * duplicate module reloads never fire the same pair/revoke/cleanup/mcp trigger twice.
 */
function claimManagedTrigger(
  stateDir: string,
  kind: "pair" | "revoke" | "cleanup" | "mcp",
  triggerAt: number
): boolean {
  const runDir = path.join(stateDir, "run");
  try {
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    hardenPermissions(runDir, true);
    const cutoff = Date.now() - TRIGGER_LOCK_TTL_MS;
    for (const entry of fs.readdirSync(runDir)) {
      if (!entry.startsWith("magpie-trigger-") || !entry.endsWith(".lock")) continue;
      const fullPath = path.join(runDir, entry);
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoff) fs.rmSync(fullPath, { force: true });
      } catch {
        // ignore concurrent cleanup race
      }
    }
    const lockPath = path.join(runDir, `magpie-trigger-${kind}-${Math.trunc(triggerAt)}.lock`);
    fs.writeFileSync(lockPath, String(Date.now()), { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      return false;
    }
    return true;
  }
}

async function stopOwnedDaemon(): Promise<boolean> {
  await stopSharedMcpEditorServer().catch(() => {});
  if (!ownedDaemon) return false;
  const current = ownedDaemon;
  ownedDaemon = null;
  await current.daemon.close().catch(() => {});
  try {
    current.oauth.close();
  } catch {
    // ignore
  }
  await current.shutdownCore().catch(() => {});
  clearTailscaleGuardCache();
  return true;
}

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  const cleanup = () => {
    void stopOwnedDaemon();
  };
  process.once("SIGTERM", cleanup);
  process.once("SIGINT", cleanup);
  process.once("beforeExit", cleanup);
}

export async function reconcileManagedTailscaleService(params: {
  config: GlobalConfig;
  stateDir: string;
  launchMode: "managed" | "manual";
  autoStart: boolean;
  remotePort: number;
  funnelPort: number;
  readOnlyMode: boolean;
  deps?: ManagedServiceDeps;
}): Promise<ManagedReconcileResult> {
  const notify = params.deps?.notify ?? ((p) => sendDesktopNotification(p));

  if (params.launchMode !== "managed" || !params.autoStart) {
    const stopped = await stopOwnedDaemon();
    return { action: stopped ? "stopped" : "noop" };
  }

  // 1. Reuse existing healthy Tailscale + OAuth daemon (e.g. external LaunchAgent or already-owned daemon)
  const currentGuard = await verifyTailscaleRemoteReady(params.stateDir, {
    forceRefresh: true,
    deps: params.deps?.guardDeps,
  });
  if (currentGuard.ready && currentGuard.port === params.remotePort && currentGuard.funnelPort === params.funnelPort) {
    return { action: "reused", mcpUrl: currentGuard.mcpUrl };
  }

  // If options changed port while we own an old daemon, stop the old one first
  if (ownedDaemon && (ownedDaemon.port !== params.remotePort || ownedDaemon.funnelPort !== params.funnelPort)) {
    await stopOwnedDaemon();
  }

  // 2. Inspect Tailscale node & Funnel readiness (strictly Tailscale-only)
  const existingRemote = loadRemoteConfig(params.stateDir);
  const detection = await detectTailscaleFunnel(
    params.remotePort,
    params.funnelPort,
    existingRemote?.tailscaleBin
  );

  if (!detection.binaryPath || !detection.node?.running || !detection.node.dnsName) {
    const reason =
      detection.diagnostics.join(" ") ||
      "Tailscale is not installed, signed in, or MagicDNS/HTTPS is disabled.";
    const issue = classifyTailscaleIssue({
      binaryPath: detection.binaryPath,
      hasNode: Boolean(detection.node),
      nodeRunning: detection.node?.running,
      magicDnsEnabled: detection.node?.magicDnsEnabled,
      dnsName: detection.node?.dnsName,
      funnelCapable: detection.node?.funnelCapable,
      diagnostics: detection.diagnostics,
    });
    openTailscaleSetupGuideInBrowser(
      params.stateDir,
      { issue, summary: reason, diagnostics: detection.diagnostics },
      params.deps?.browserDeps
    );
    notify({
      title: "Gemini Use (Magpie)",
      subtitle: issue === "not_installed" ? "未安装 Tailscale（已打开安装向导）" : "Tailscale 未就绪（已打开配置向导）",
      body: reason,
    });
    return { action: "failed", reason };
  }

  if (detection.funnel?.conflictTarget) {
    const reason = detection.diagnostics.join(" ");
    openTailscaleSetupGuideInBrowser(
      params.stateDir,
      { issue: "port_conflict", summary: reason, diagnostics: detection.diagnostics },
      params.deps?.browserDeps
    );
    notify({
      title: "Gemini Use (Magpie)",
      subtitle: "Tailscale Funnel 端口冲突（已打开排查向导）",
      body: reason,
    });
    return { action: "failed", reason };
  }

  const publicUrl = formatTailscalePublicUrl(detection.node.dnsName, params.funnelPort);

  // 3. Start an owned OAuth 2.0 HTTP daemon on loopback BEFORE enabling Funnel (Fail-Closed)
  if (!ownedDaemon) {
    const runtimeConfig: GlobalConfig = {
      ...params.config,
      permissions: {
        ...params.config.permissions,
        readOnlyMode: params.config.permissions.readOnlyMode || params.readOnlyMode,
      },
    };
    const core = createRuntimeCore(runtimeConfig, { isDaemonMode: true });
    await core.taskManager.init();
    await core.processRegistry.init();
    // Connect downstream MCP proxy servers in the background so a slow/offline downstream server
    // can never block or abort local OAuth daemon startup.
    void core.mcpProxy.connectAll().catch(() => {});

    const shutdownCore = async () => {
      await core.mcpProxy.closeAll().catch(() => {});
      await core.processRegistry.shutdown().catch(() => {});
      await core.taskManager.shutdown().catch(() => {});
    };

    let closeFamilyRef: ((familyId: string) => void) | undefined;
    let closeAllRef: (() => void) | undefined;

    const oauth = new OAuthProvider({
      publicUrl,
      stateDir: params.stateDir,
      onFamilyRevoked: (fam) => closeFamilyRef?.(fam),
      onAllRevoked: () => closeAllRef?.(),
    });

    try {
      const daemon = await startHttpDaemon(core, {
        host: "127.0.0.1",
        port: params.remotePort,
        oauth,
        stateDir: params.stateDir,
      });
      closeFamilyRef = daemon.closeFamilySessions;
      closeAllRef = daemon.closeAllOAuthSessions;
      ownedDaemon = {
        daemon,
        oauth,
        port: params.remotePort,
        funnelPort: params.funnelPort,
        shutdownCore,
      };
      registerExitCleanup();
    } catch (err) {
      oauth.close();
      await shutdownCore();
      const reason = `Failed to start OAuth daemon on 127.0.0.1:${params.remotePort}: ${
        err instanceof Error ? err.message : String(err)
      }`;
      notify({
        title: "Gemini Use (Magpie)",
        subtitle: "OAuth 服务启动失败",
        body: reason,
      });
      return { action: "failed", reason };
    }
  }

  // 4. Enable Tailscale Funnel LAST after OAuth daemon is bound on loopback
  const tsRes = await enableTailscaleFunnel(
    params.remotePort,
    params.funnelPort,
    detection.binaryPath
  );
  if (!tsRes.ok || !tsRes.publicUrl) {
    if (tsRes.approvalUrl) {
      saveRemoteConfig(params.stateDir, {
        publicUrl: tsRes.publicUrl ?? publicUrl,
        host: "127.0.0.1",
        port: params.remotePort,
        funnelPort: params.funnelPort,
        mode: "tailscale",
        tailscaleBin: tsRes.binaryPath ?? detection.binaryPath,
        updatedAt: new Date().toISOString(),
      });
      openTailscaleSetupGuideInBrowser(
        params.stateDir,
        {
          issue: "approval_required",
          summary: tsRes.message,
          diagnostics: [tsRes.message],
          approvalUrl: tsRes.approvalUrl,
        },
        params.deps?.browserDeps
      );
      notify({
        title: "Gemini Use (Magpie)",
        subtitle: "需要一次性 Tailscale Funnel 审批（已打开浏览器）",
        body: `请在浏览器完成授权后重试：${tsRes.approvalUrl}`,
      });
      return {
        action: "approval_required",
        approvalUrl: tsRes.approvalUrl,
        reason: tsRes.message,
      };
    }

    await stopOwnedDaemon();
    notify({
      title: "Gemini Use (Magpie)",
      subtitle: "Tailscale Funnel 开启失败",
      body: tsRes.message,
    });
    return { action: "failed", reason: tsRes.message };
  }

  saveRemoteConfig(params.stateDir, {
    publicUrl: tsRes.publicUrl,
    host: "127.0.0.1",
    port: params.remotePort,
    funnelPort: params.funnelPort,
    mode: "tailscale",
    tailscaleBin: tsRes.binaryPath ?? detection.binaryPath,
    updatedAt: new Date().toISOString(),
  });
  clearTailscaleGuardCache();

  const mcpUrl = `${tsRes.publicUrl.replace(/\/+$/, "")}/mcp`;
  notify({
    title: "Gemini Use (Magpie)",
    subtitle: "Tailscale + OAuth 服务已就绪",
    body: `MCP URL: ${mcpUrl}`,
  });

  return { action: "started", mcpUrl };
}

export async function handleManagedPairTrigger(params: {
  stateDir: string;
  pairTriggerAt?: number;
  deps?: ManagedServiceDeps;
}): Promise<{ triggered: boolean; ok?: boolean; mcpUrl?: string; passcode?: string; reason?: string }> {
  const triggerAt = params.pairTriggerAt;
  if (typeof triggerAt !== "number" || !Number.isFinite(triggerAt) || triggerAt <= 0) {
    return { triggered: false };
  }
  if (triggerAt <= lastHandledPairTriggerAt) {
    return { triggered: false };
  }
  const now = params.deps?.now ? params.deps.now() : Date.now();
  if (now - triggerAt > PAIR_TRIGGER_FRESH_WINDOW_MS) {
    lastHandledPairTriggerAt = triggerAt;
    return { triggered: false, reason: "stale_trigger_ignored" };
  }

  if (!claimManagedTrigger(params.stateDir, "pair", triggerAt)) {
    lastHandledPairTriggerAt = triggerAt;
    return { triggered: false, reason: "already_handled" };
  }

  lastHandledPairTriggerAt = triggerAt;
  const notify = params.deps?.notify ?? ((p) => sendDesktopNotification(p));
  const openPair =
    params.deps?.openPairing ??
    ((sd, ttl) => openTailscalePairing(sd, ttl, { deps: params.deps?.guardDeps }));

  try {
    const res = await openPair(params.stateDir, 300);
    if (res.ok === true && typeof res.passcode === "string" && typeof res.mcpUrl === "string") {
      const expiresInSec = typeof res.expiresInSec === "number" ? res.expiresInSec : 300;
      const guide = openPairingGuideInBrowser(
        params.stateDir,
        { mcpUrl: res.mcpUrl, passcode: res.passcode, expiresInSec },
        params.deps?.browserDeps
      );
      notify({
        title: "Gemini Use OAuth 配对已就绪 (已打开浏览器)",
        subtitle: `配对码: ${res.passcode}${guide.copiedToClipboard ? " · URL已复制" : ""}`,
        body: `MCP URL: ${res.mcpUrl}`,
      });
      return {
        triggered: true,
        ok: true,
        mcpUrl: res.mcpUrl,
        passcode: res.passcode,
      };
    }

    const msg = typeof res.message === "string" ? res.message : "Tailscale OAuth daemon is not ready.";
    notify({
      title: "Gemini Use 配对未就绪",
      subtitle: "请先确认已安装并启用 Tailscale + OAuth 服务",
      body: msg,
    });
    return { triggered: true, ok: false, reason: msg };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    notify({
      title: "Gemini Use 配对失败",
      subtitle: "无法连接本地 OAuth Admin IPC",
      body: msg,
    });
    return { triggered: true, ok: false, reason: msg };
  }
}

export async function handleManagedRevokeTrigger(params: {
  stateDir: string;
  revokeTriggerAt?: number;
  revokeReopenPair?: boolean;
  deps?: ManagedServiceDeps;
}): Promise<{
  triggered: boolean;
  ok?: boolean;
  reopenedPairing?: boolean;
  revokedTokens?: number;
  revokedClients?: number;
  mcpUrl?: string;
  passcode?: string;
  reason?: string;
}> {
  const triggerAt = params.revokeTriggerAt;
  if (typeof triggerAt !== "number" || !Number.isFinite(triggerAt) || triggerAt <= 0) {
    return { triggered: false };
  }
  if (triggerAt <= lastHandledRevokeTriggerAt) {
    return { triggered: false };
  }
  const now = params.deps?.now ? params.deps.now() : Date.now();
  if (now - triggerAt > PAIR_TRIGGER_FRESH_WINDOW_MS) {
    lastHandledRevokeTriggerAt = triggerAt;
    return { triggered: false, reason: "stale_trigger_ignored" };
  }

  if (!claimManagedTrigger(params.stateDir, "revoke", triggerAt)) {
    lastHandledRevokeTriggerAt = triggerAt;
    return { triggered: false, reason: "already_handled" };
  }

  lastHandledRevokeTriggerAt = triggerAt;
  const notify = params.deps?.notify ?? ((p) => sendDesktopNotification(p));
  const reopenPairing = params.revokeReopenPair === true;
  const doRevoke =
    params.deps?.revokeOAuth ??
    ((sd, opts) => revokeTailscaleOAuth(sd, { ...opts, deps: params.deps?.guardDeps }));

  try {
    const res = await doRevoke(params.stateDir, { reopenPairing, ttlSec: 300 });
    if (res.ok === true) {
      const revokedTokens = typeof res.revokedTokens === "number" ? res.revokedTokens : 0;
      const revokedClients = typeof res.revokedClients === "number" ? res.revokedClients : 0;
      if (reopenPairing && typeof res.passcode === "string" && typeof res.mcpUrl === "string") {
        const expiresInSec = typeof res.expiresInSec === "number" ? res.expiresInSec : 300;
        const guide = openPairingGuideInBrowser(
          params.stateDir,
          {
            mcpUrl: res.mcpUrl,
            passcode: res.passcode,
            expiresInSec,
            revokedPrevious: true,
            revokedTokens,
            revokedClients,
          },
          params.deps?.browserDeps
        );
        notify({
          title: "Gemini Use 已重置认证 (已打开浏览器配对页)",
          subtitle: `新配对码: ${res.passcode}${guide.copiedToClipboard ? " · URL已复制" : ""}`,
          body: `请到 Gemini Desktop 重新连接: ${res.mcpUrl}`,
        });
        return {
          triggered: true,
          ok: true,
          reopenedPairing: true,
          revokedTokens,
          revokedClients,
          mcpUrl: res.mcpUrl,
          passcode: res.passcode,
        };
      }
      clearPairingGuideFile(params.stateDir);
      notify({
        title: "Gemini Use 已取消全部 OAuth 认证",
        subtitle: `已吊销 ${revokedTokens} 个令牌 / ${revokedClients} 个客户端`,
        body: "远程 MCP 会话已断开，需重新配对后方可接入。",
      });
      return {
        triggered: true,
        ok: true,
        reopenedPairing: false,
        revokedTokens,
        revokedClients,
      };
    }

    const msg = typeof res.message === "string" ? res.message : "Tailscale OAuth daemon is not ready.";
    notify({
      title: "Gemini Use 取消认证未就绪",
      subtitle: "请先启用 Tailscale + OAuth 服务",
      body: msg,
    });
    return { triggered: true, ok: false, reason: msg };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    notify({
      title: "Gemini Use 取消认证失败",
      subtitle: "无法连接本地 OAuth Admin IPC",
      body: msg,
    });
    return { triggered: true, ok: false, reason: msg };
  }
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function handleManagedCleanupTrigger(params: {
  stateDir: string;
  cleanupTriggerAt?: number;
  cleanupScope?: CleanupScope;
  deps?: ManagedServiceDeps;
}): { triggered: boolean; result?: CleanupResult; reason?: string } {
  const triggerAt = params.cleanupTriggerAt;
  if (typeof triggerAt !== "number" || !Number.isFinite(triggerAt) || triggerAt <= 0) {
    return { triggered: false };
  }
  if (triggerAt <= lastHandledCleanupTriggerAt) {
    return { triggered: false };
  }
  const now = params.deps?.now ? params.deps.now() : Date.now();
  if (now - triggerAt > PAIR_TRIGGER_FRESH_WINDOW_MS) {
    lastHandledCleanupTriggerAt = triggerAt;
    return { triggered: false, reason: "stale_trigger_ignored" };
  }

  if (!claimManagedTrigger(params.stateDir, "cleanup", triggerAt)) {
    lastHandledCleanupTriggerAt = triggerAt;
    return { triggered: false, reason: "already_handled" };
  }

  lastHandledCleanupTriggerAt = triggerAt;
  const scope: CleanupScope = params.cleanupScope ?? "all";
  const notify = params.deps?.notify ?? ((p) => sendDesktopNotification(p));
  const runCleanup = params.deps?.cleanupHistory ?? cleanupHistoricalData;

  const result = runCleanup(params.stateDir, scope);
  if (result.ok) {
    notify({
      title: "Gemini Use 历史数据已清理",
      subtitle: `释放 ${formatBytesShort(result.freedBytes)}`,
      body: `清理任务 ${result.deletedTasks} 条、进程记录 ${result.deletedProcesses} 条、日志文件 ${result.deletedLogFiles} 个`,
    });
  } else {
    notify({
      title: "Gemini Use 清理未完全成功",
      subtitle: "部分历史数据清理失败",
      body: result.message ?? "未知错误",
    });
  }
  return { triggered: true, result };
}

export type ManagedMcpActionKind = "open_editor" | "toggle" | "reconnect";

export async function triggerDaemonMcpProxyReload(
  stateDir: string,
  serverId?: string
): Promise<McpMutationResult> {
  try {
    const res = await callAdminIpc<{
      ok?: boolean;
      servers?: RedactedDownstreamServerSummary[];
      error?: string;
      message?: string;
    }>(stateDir, "POST", "/mcp-proxy/reload", serverId ? { serverId } : {}, {
      timeoutMs: 25_000,
    });
    if (res.ok === true) {
      return {
        ok: true,
        reloadedDaemon: true,
        servers: Array.isArray(res.servers) ? res.servers : undefined,
      };
    }
    return {
      ok: false,
      reloadedDaemon: false,
      warning: res.error || res.message || "守护进程重载第三方 MCP 失败。",
    };
  } catch {
    return {
      ok: true,
      reloadedDaemon: false,
      warning: "配置已更新，但本地守护进程未运行或暂不可达；启动服务后将自动生效。",
    };
  }
}

export async function handleManagedMcpTrigger(params: {
  stateDir: string;
  configPath?: string;
  remotePort: number;
  readOnlyMode: boolean;
  mcpActionTriggerAt?: number;
  mcpActionKind?: ManagedMcpActionKind;
  mcpActionServerId?: string;
  mcpActionEnabled?: boolean;
  syncLocalCore?: (serverId?: string) => Promise<void>;
  onFeedback?: (feedback: McpActionFeedback) => void;
  onRefreshLiveStatus?: () => Promise<void>;
  deps?: ManagedServiceDeps;
}): Promise<{ triggered: boolean; ok?: boolean; message?: string; url?: string }> {
  const triggerAt = params.mcpActionTriggerAt;
  const kind = params.mcpActionKind;
  if (
    typeof triggerAt !== "number" ||
    !Number.isFinite(triggerAt) ||
    triggerAt <= 0 ||
    !kind
  ) {
    return { triggered: false };
  }
  if (triggerAt <= lastHandledMcpTriggerAt) {
    return { triggered: false };
  }
  const now = params.deps?.now ? params.deps.now() : Date.now();
  if (now - triggerAt > PAIR_TRIGGER_FRESH_WINDOW_MS) {
    lastHandledMcpTriggerAt = triggerAt;
    return { triggered: false, message: "stale_trigger_ignored" };
  }

  if (!claimManagedTrigger(params.stateDir, "mcp", triggerAt)) {
    lastHandledMcpTriggerAt = triggerAt;
    return { triggered: false, message: "already_handled" };
  }

  lastHandledMcpTriggerAt = triggerAt;
  const configPath = params.configPath ?? resolveGlobalConfigPath();
  const notify = params.deps?.notify ?? ((p) => sendDesktopNotification(p));

  const runReloadAndSync = async (
    mutKind: "upsert" | "toggle" | "delete" | "reconnect",
    serverId?: string
  ): Promise<McpMutationResult> => {
    const reloadRes = await triggerDaemonMcpProxyReload(params.stateDir, serverId);
    await params.syncLocalCore?.(serverId).catch(() => {});

    let ok = reloadRes.ok;
    let message: string;
    if (mutKind === "reconnect" && !reloadRes.reloadedDaemon) {
      ok = false;
      message = "本地守护进程未运行，无法热重连；请先启动 Tailscale + OAuth 服务。";
    } else if (reloadRes.warning) {
      message = reloadRes.warning;
    } else if (mutKind === "reconnect") {
      message = serverId ? `已重新连接第三方 MCP「${serverId}」` : "已完成全部第三方 MCP 热重载";
    } else if (mutKind === "toggle") {
      message = serverId ? `已更新「${serverId}」启用状态并热重载` : "已更新启用状态并热重载";
    } else if (mutKind === "delete") {
      message = serverId ? `已删除第三方 MCP「${serverId}」并热重载` : "已删除并热重载";
    } else {
      message = serverId ? `已保存第三方 MCP「${serverId}」并热重载` : "已保存并热重载";
    }

    params.onFeedback?.({
      at: Date.now(),
      kind: mutKind,
      ok,
      ...(serverId ? { serverId } : {}),
      message,
    });
    await params.onRefreshLiveStatus?.().catch(() => {});
    return {
      ...reloadRes,
      ok,
      ...(mutKind === "reconnect" && !reloadRes.reloadedDaemon ? { warning: message } : {}),
    };
  };

  try {
    if (kind === "open_editor") {
      const { probeLocalHealthSnapshot } = await import("./live-status.js");
      const opened = await openMcpEditorInBrowser({
        configPath,
        stateDir: params.stateDir,
        readOnlyMode: params.readOnlyMode,
        editServerId: params.mcpActionServerId,
        getLiveServers: async () => {
          const snap = await probeLocalHealthSnapshot(
            params.remotePort,
            undefined,
            params.stateDir,
            configPath
          );
          return snap.mcpProxy.servers;
        },
        onAfterMutate: async ({ kind: mutKind, serverId }) => runReloadAndSync(mutKind, serverId),
        browserDeps: params.deps?.browserDeps,
      });

      const msg = opened.openedBrowser
        ? "已在浏览器打开第三方 MCP 安全配置页（仅本机 127.0.0.1 可访问）"
        : `第三方 MCP 配置页已就绪：${opened.url}`;
      params.onFeedback?.({
        at: Date.now(),
        kind: "open_editor",
        ok: true,
        ...(params.mcpActionServerId ? { serverId: params.mcpActionServerId } : {}),
        message: msg,
      });
      await params.onRefreshLiveStatus?.().catch(() => {});
      return { triggered: true, ok: true, message: msg, url: opened.url };
    }

    if (kind === "toggle") {
      const serverId = params.mcpActionServerId?.trim();
      if (params.readOnlyMode) {
        const msg = "插件宿主处于只读保护模式，禁止启停第三方 MCP。";
        params.onFeedback?.({
          at: Date.now(),
          kind: "toggle",
          ok: false,
          ...(serverId ? { serverId } : {}),
          message: msg,
        });
        await params.onRefreshLiveStatus?.().catch(() => {});
        return { triggered: true, ok: false, message: msg };
      }
      if (!serverId || typeof params.mcpActionEnabled !== "boolean") {
        const msg = "缺少要切换的第三方 MCP 服务 ID 或目标状态。";
        params.onFeedback?.({ at: Date.now(), kind: "toggle", ok: false, message: msg });
        await params.onRefreshLiveStatus?.().catch(() => {});
        return { triggered: true, ok: false, message: msg };
      }
      const consistency = await defaultVerifyDaemonConfigPath(params.stateDir, configPath);
      if (!consistency.ok) {
        const msg = consistency.message ?? "守护进程配置文件路径不一致，已中止写入。";
        params.onFeedback?.({ at: Date.now(), kind: "toggle", ok: false, serverId, message: msg });
        await params.onRefreshLiveStatus?.().catch(() => {});
        return { triggered: true, ok: false, message: msg };
      }
      setMcpServerEnabledInConfigFile(configPath, serverId, params.mcpActionEnabled);
      const res = await runReloadAndSync("toggle", serverId);
      if (res.ok) {
        notify({
          title: "Gemini Use 第三方 MCP 已更新",
          subtitle: `${serverId} · ${params.mcpActionEnabled ? "已启用" : "已禁用"}`,
          body: res.warning ?? "已自动热重载下游 MCP 连接。",
        });
      }
      return { triggered: true, ok: res.ok, message: res.warning };
    }

    if (kind === "reconnect") {
      const res = await runReloadAndSync("reconnect", params.mcpActionServerId);
      return { triggered: true, ok: res.ok, message: res.warning };
    }

    return { triggered: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    params.onFeedback?.({
      at: Date.now(),
      kind,
      ok: false,
      ...(params.mcpActionServerId ? { serverId: params.mcpActionServerId } : {}),
      message: msg,
    });
    await params.onRefreshLiveStatus?.().catch(() => {});
    return { triggered: true, ok: false, message: msg };
  }
}
