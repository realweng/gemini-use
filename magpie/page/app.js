const I18N = {
  zh: {
    title: "Gemini Use · Tailscale 远程接入",
    subtitle: "默认通过 Magpie 沙盒托管运行 Tailscale Funnel + OAuth 2.0 远程服务，已支持原生钥匙串、SSH 与 Git 远端访问。",
    badgeMode: "Magpie 沙盒默认托管",
    badgeOAuth: "Tailscale Funnel + OAuth 2.0",
    badgeTools: "5 个 CQRS / 运维工具",
    statusTitle: "实时连接与配对状态",
    refreshBtn: "刷新状态",
    tileServiceLabel: "本地 OAuth 服务",
    tileOAuthLabel: "Gemini App OAuth 授权",
    tilePairingLabel: "配对窗口状态",
    tileMcpLabel: "MCP 接入与会话状态",
    statusChecking: "检测中…",
    liveMcpUrlLabel: "MCP 接入地址",
    snapshotPending: "等待插件宿主同步",
    snapshotPendingMeta: "请在 Magpie 重载插件，宿主将自动每 4 秒同步实时状态",
    serviceOnline: "运行中",
    serviceOffline: "未启动或端口不可达",
    serviceOfflineMeta: "请开启下方「自动启动」开关或检查本地端口",
    serviceMetaPort: "端口",
    serviceMetaReadOnly: "只读保护已开启",
    serviceMetaKeychain: "钥匙串可用",
    oauthAuthorized: "已授权成功",
    oauthWaiting: "等待 Gemini App 授权",
    oauthLocked: "授权已锁定",
    oauthLockedMeta: "多次尝试失败，请稍后重试或重新触发配对",
    oauthUnpaired: "尚未授权",
    oauthUnpairedMeta: "点击下方「开启 5 分钟配对」并在 Gemini App 完成 OAuth",
    oauthClientsUnit: "个客户端",
    oauthFamilies: "活跃令牌族",
    oauthRecentErr: "最近异常",
    oauthOffline: "未检测",
    oauthOfflineMeta: "本地服务启动后自动检测",
    pairingOpen: "已开启",
    pairingOpenMeta: "剩余",
    pairingOpenHint: "允许 Gemini App 完成一次性注册与授权",
    pairingLocked: "已锁定",
    pairingClosed: "已关闭（默认安全关闭）",
    pairingClosedPairedMeta: "已授权客户端不受影响，如需接入新设备可重新开启",
    pairingClosedUnpairedMeta: "点击下方「开启 5 分钟配对」打开临时窗口",
    pairingOffline: "未检测",
    pairingOfflineMeta: "本地服务未运行",
    mcpConnected: "已接入 · 活跃",
    mcpSessionsUnit: "个会话",
    mcpReadyAuthed: "已接入 · 待命",
    mcpReadyAuthedMeta: "Gemini App OAuth 已生效，等待发起工具调用",
    mcpNotConnected: "未接入",
    mcpNotConnectedMeta: "完成 Gemini App OAuth 授权后即可建立 MCP 会话",
    mcpOffline: "未连接",
    mcpOfflineMeta: "本地服务未运行",
    mcpTasks: "活跃任务",
    mcpProcs: "后台进程",
    updatedAt: "更新于",
    managedCtrlTitle: "Magpie 沙盒托管控制",
    manualActiveNotice: "当前已切换为「手动命令行独立服务」模式；点击下方「开启配对」或取消底部手动模式开关可恢复默认沙盒托管。",
    autoStartLabel: "随 Magpie 自动启动 Tailscale + OAuth 服务",
    autoStartHint: "开启后，插件宿主会先检测 Tailscale 与本地 OAuth 服务（未安装 Tailscale 时自动打开浏览器安装向导；已有健康服务则直接复用，否则自动拉起）。",
    pairBtn: "开启 5 分钟配对（打开浏览器复制 URL & 配对码）",
    revokePairBtn: "一键取消旧认证并重新配对",
    revokeOnlyBtn: "仅取消全部 OAuth 认证",
    pairTriggered: "已触发配对：将自动打开浏览器展示 MCP URL 与 8 位一次性配对码，并弹出系统通知。",
    revokePairTriggered: "已触发取消旧认证并重新配对：原有客户端将立即失效，浏览器会打开新的配对向导。",
    revokeOnlyTriggered: "已触发取消全部 OAuth 认证：所有已配对客户端令牌将立即吊销。",
    optFunnelPort: "Tailscale Funnel 外部端口",
    optRemotePort: "本地 OAuth 守护端口",
    optReadOnly: "插件宿主只读保护（禁止 write 工具）",
    tsInstallSummary: "尚未安装 Tailscale？展开查看安装命令（未安装时点击开关也会自动弹出浏览器向导）",
    tsInstallHint: "本插件仅支持 Tailscale Funnel + OAuth 2.0 安全远程模式。请先安装并登录 Tailscale，且在控制台 DNS 页面开启 MagicDNS 与 HTTPS：",
    managedNoteTitle: "沙盒托管运行说明",
    managedNote1: "已验证 Magpie 沙盒可直接访问 macOS 登录钥匙串、SSH 代理（~/.ssh 与 ssh-agent）以及内外网 Git 仓库，日常开发默认使用此模式即可。",
    managedNote2: "托管拉起的服务生命周期随 Magpie 启停（若本机已有独立 OS 服务在运行则自动复用且不受退出影响）。",
    managedNote3: "8 位一次性配对码不在页面常驻显示，点击配对后会通过浏览器向导与系统桌面通知安全展示。",
    toolsTitle: "已暴露给 Magpie Agent 的工具（/mcp/magpie/tools）",
    toolsHint: "在「资源库 → MCP → gemini-use」中勾选目标 Agent 后即可在对话中直接触发以下工具：",
    toolStatus: "检查 Tailscale Funnel、OAuth 守护进程与配对状态（始终可调用）。",
    toolPair: "开启一次性 OAuth 配对窗口并返回 MCP URL 与配对码。",
    toolRevoke: "一键吊销全部旧 OAuth 令牌并可选立即重开新配对窗口。",
    toolRead: "Tailscale 守卫的只读入口（fs_read / repo_gather / git_inspect / describe 等）。",
    toolWrite: "Tailscale 守卫的写入/执行入口（fs_batch_edit / shell_exec / agent_run 等，受只读开关约束）。",
    manualFoldSummary: "高级：手动命令行独立系统服务（退出 Magpie 后仍全天候在线）",
    manualModeLabel: "改由手动命令行管理（禁用 Magpie 自动拉起）",
    manualModeHint: "仅在你想自行通过 LaunchAgent / systemd / Task Scheduler 独立托管后台进程时开启；关闭后恢复默认 Magpie 沙盒托管。",
    manualCmdTitle: "独立系统服务常用命令",
    step2Title: "初始化 Tailscale Funnel + OAuth 独立服务",
    step2Hint: "先启动本地 OAuth 2.0 后台服务并校验 401 鉴权，确认无误后再开启 Tailscale Funnel（Fail-Closed）。",
    step3Title: "开启 5 分钟配对窗口",
    step3Hint: "在 Gemini Desktop 的 Customize → Connected Apps → + Custom 中粘贴 https://<device>.<tailnet>.ts.net/mcp，并输入终端输出的 8 位一次性配对码。",
    step4Title: "日常自检、只读冻结与停用",
    copy: "复制",
    copied: "已复制",
    saved: "已保存（插件宿主将自动重载）",
    saving: "保存中…",
  },
  en: {
    title: "Gemini Use · Tailscale Remote Access",
    subtitle: "Runs Tailscale Funnel + OAuth 2.0 in Magpie's sandbox by default, with native Keychain, SSH agent, and Git remote support.",
    badgeMode: "Magpie Sandbox Default",
    badgeOAuth: "Tailscale Funnel + OAuth 2.0",
    badgeTools: "5 CQRS / Ops Tools",
    statusTitle: "Live Pairing & MCP Connection Status",
    refreshBtn: "Refresh",
    tileServiceLabel: "Local OAuth Service",
    tileOAuthLabel: "Gemini App OAuth",
    tilePairingLabel: "Pairing Window",
    tileMcpLabel: "MCP Connection",
    statusChecking: "Checking...",
    liveMcpUrlLabel: "MCP URL",
    snapshotPending: "Waiting for host sync",
    snapshotPendingMeta: "Reload the plugin in Magpie; host syncs live status every 4s",
    serviceOnline: "Running",
    serviceOffline: "Offline / Unreachable",
    serviceOfflineMeta: "Enable auto-start below or verify local port",
    serviceMetaPort: "Port",
    serviceMetaReadOnly: "Read-only guard ON",
    serviceMetaKeychain: "Keychain OK",
    oauthAuthorized: "Authorized",
    oauthWaiting: "Waiting for Gemini App OAuth",
    oauthLocked: "Locked",
    oauthLockedMeta: "Temporarily locked after failed attempts",
    oauthUnpaired: "Not Authorized",
    oauthUnpairedMeta: "Click 'Open 5-Min Pairing' below to authorize Gemini App",
    oauthClientsUnit: "client(s)",
    oauthFamilies: "Token families",
    oauthRecentErr: "Recent error",
    oauthOffline: "Unavailable",
    oauthOfflineMeta: "Checks automatically once local service starts",
    pairingOpen: "Open",
    pairingOpenMeta: "Remaining",
    pairingOpenHint: "Ready for one-time Gemini App registration & OAuth",
    pairingLocked: "Locked",
    pairingClosed: "Closed (secure default)",
    pairingClosedPairedMeta: "Existing authorized clients stay connected",
    pairingClosedUnpairedMeta: "Click 'Open 5-Min Pairing' below to open a temporary window",
    pairingOffline: "Unavailable",
    pairingOfflineMeta: "Local service is not running",
    mcpConnected: "Connected · Active",
    mcpSessionsUnit: "session(s)",
    mcpReadyAuthed: "Connected · Idle",
    mcpReadyAuthedMeta: "Gemini App OAuth is active; waiting for tool calls",
    mcpNotConnected: "Not Connected",
    mcpNotConnectedMeta: "Complete Gemini App OAuth to establish an MCP session",
    mcpOffline: "Disconnected",
    mcpOfflineMeta: "Local service is not running",
    mcpTasks: "Tasks",
    mcpProcs: "Processes",
    updatedAt: "Updated",
    managedCtrlTitle: "Magpie Sandbox Controls",
    manualActiveNotice: "Manual CLI mode is active. Click 'Open 5-Min Pairing' below or disable the manual switch at the bottom to return to Magpie sandbox mode.",
    autoStartLabel: "Auto-start Tailscale + OAuth service with Magpie",
    autoStartHint: "Checks Tailscale and local OAuth service on startup (opens browser guide if Tailscale is missing; reuses healthy service or starts one).",
    pairBtn: "Open 5-Min Pairing (Browser Guide + Copy URL & Passcode)",
    revokePairBtn: "Revoke Existing Auth & Re-Pair",
    revokeOnlyBtn: "Revoke All OAuth Auth Only",
    pairTriggered: "Pairing triggered: browser guide will open with MCP URL + 8-char passcode alongside a desktop notification.",
    revokePairTriggered: "Revoke & re-pair triggered: existing clients will be invalidated and a fresh pairing guide will open.",
    revokeOnlyTriggered: "Revoke triggered: all paired OAuth tokens and clients will be invalidated.",
    optFunnelPort: "Tailscale Funnel External Port",
    optRemotePort: "Local OAuth Daemon Port",
    optReadOnly: "Plugin Host Read-Only Guard (blocks write tool)",
    tsInstallSummary: "Tailscale not installed yet? Expand install commands (also opens automatically if missing)",
    tsInstallHint: "This plugin enforces Tailscale Funnel + OAuth 2.0 remote security. Install and sign in to Tailscale, and enable MagicDNS + HTTPS in your Tailscale DNS settings:",
    managedNoteTitle: "Magpie Sandbox Notes",
    managedNote1: "Verified native access to macOS Keychain, ssh-agent (~/.ssh), and internal/external Git remotes inside Magpie's sandbox.",
    managedNote2: "Services launched by the plugin follow Magpie's lifecycle (an existing standalone OS service is reused and stays independent).",
    managedNote3: "One-time 8-char pairing passcodes are never kept on this page; they are shown securely via the browser guide and desktop notification.",
    toolsTitle: "Tools Exposed to Magpie Agents (/mcp/magpie/tools)",
    toolsHint: "Tick target agents under Library -> MCP -> gemini-use to invoke these tools directly in chat:",
    toolStatus: "Inspect Tailscale Funnel, OAuth daemon health, and pairing state (always callable).",
    toolPair: "Open a one-time OAuth pairing window and return MCP URL + passcode.",
    toolRevoke: "Revoke all existing OAuth tokens/clients and optionally open a fresh pairing window.",
    toolRead: "Tailscale-guarded read-only entry (fs_read, repo_gather, git_inspect, describe, etc.).",
    toolWrite: "Tailscale-guarded write/exec entry (fs_batch_edit, shell_exec, agent_run, etc.; honors read-only guard).",
    manualFoldSummary: "Advanced: Manual CLI Standalone OS Service (24/7 outside Magpie)",
    manualModeLabel: "Manage manually via CLI (disable Magpie auto-launch)",
    manualModeHint: "Enable only if you run a standalone LaunchAgent / systemd / Task Scheduler daemon yourself; leave off for default Magpie sandbox hosting.",
    manualCmdTitle: "Standalone OS Service Commands",
    step2Title: "Initialize Tailscale Funnel + OAuth Service",
    step2Hint: "Starts the OAuth 2.0 OS service, verifies 401 enforcement on loopback, and enables Tailscale Funnel last (fail-closed).",
    step3Title: "Open 5-Minute Pairing Window",
    step3Hint: "Paste https://<device>.<tailnet>.ts.net/mcp in Gemini Desktop -> Customize -> Connected Apps -> + Custom and enter the 8-char passcode printed in your terminal.",
    step4Title: "Day-2 Diagnostics, Read-Only Kill-Switch & Teardown",
    copy: "Copy",
    copied: "Copied",
    saved: "Saved (plugin host will reload)",
    saving: "Saving...",
  },
};

const DEFAULT_REMOTE_PORT = 3847;
const POLL_INTERVAL_MS = 4000;

const state = {
  lang: "zh",
  platform: "unix",
  launchMode: "managed",
  autoStart: false,
  pairTriggerAt: undefined,
  revokeTriggerAt: undefined,
  revokeReopenPair: false,
  funnelPort: 443,
  remotePort: DEFAULT_REMOTE_PORT,
  readOnlyMode: false,
};

let saveTimer = null;
let pollTimer = null;
let countdownTimer = null;
let lastSnapshot = null;
let snapshotMissing = false;
let lastLoadedDate = null;

function pickLang(rawLang) {
  if (typeof rawLang === "string" && rawLang.toLowerCase().startsWith("zh")) {
    return "zh";
  }
  return "en";
}

function getDict() {
  return I18N[state.lang] || I18N.en;
}

function applyTranslations() {
  const dict = getDict();
  document.documentElement.lang = state.lang;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key && dict[key]) {
      el.textContent = dict[key];
    }
  });
  renderLiveStatus();
}

function renderModeState() {
  const isManual = state.launchMode === "manual";
  const manualToggle = document.getElementById("opt-manual-mode");
  const manualBanner = document.getElementById("manual-mode-banner");
  const manualFoldout = document.getElementById("panel-manual");

  if (manualToggle) manualToggle.checked = isManual;
  if (manualBanner) manualBanner.classList.toggle("hidden", !isManual);
  if (isManual && manualFoldout && !manualFoldout.open) {
    manualFoldout.open = true;
  }
}

function renderCommands() {
  const port = state.remotePort;
  const funnelPort = state.funnelPort;
  const initFlags = `--port ${port} --funnel-port ${funnelPort}`;

  const cmdInit =
    state.platform === "windows"
      ? `node .\\dist\\index.js remote init ${initFlags}`
      : `node ./dist/index.js remote init ${initFlags}`;

  const cmdPair =
    state.platform === "windows"
      ? `node .\\dist\\index.js oauth pair`
      : `node ./dist/index.js oauth pair`;

  const cmdOps =
    state.platform === "windows"
      ? [
          "node .\\dist\\index.js remote doctor",
          "node .\\dist\\index.js oauth status",
          "node .\\dist\\index.js oauth revoke --all",
          "node .\\dist\\index.js permissions readonly on",
          "node .\\dist\\index.js remote disable",
        ].join("\n")
      : [
          "node ./dist/index.js remote doctor",
          "node ./dist/index.js oauth status",
          "node ./dist/index.js oauth revoke --all",
          "node ./dist/index.js permissions readonly on",
          "node ./dist/index.js remote disable",
        ].join("\n");

  const cmdTsInstall = [
    "# macOS (Homebrew)",
    "brew install --cask tailscale",
    "# Windows (winget)",
    "winget install Tailscale.Tailscale",
    "# Linux",
    "curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up",
  ].join("\n");

  document.getElementById("cmd-init").textContent = cmdInit;
  document.getElementById("cmd-pair").textContent = cmdPair;
  document.getElementById("cmd-ops").textContent = cmdOps;
  const tsInstallEl = document.getElementById("cmd-ts-install");
  if (tsInstallEl) tsInstallEl.textContent = cmdTsInstall;
}

function formatRemaining(expiresAt) {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return "";
  const remainSec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  const min = Math.floor(remainSec / 60);
  const sec = remainSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function formatClock(date) {
  if (!(date instanceof Date)) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function setTile(tileId, tileState, titleText, metaText) {
  const tile = document.getElementById(tileId);
  const textEl = document.getElementById(`${tileId}-text`);
  const metaEl = document.getElementById(`${tileId}-meta`);
  if (tile) tile.setAttribute("data-state", tileState);
  if (textEl) textEl.textContent = titleText;
  if (metaEl) metaEl.textContent = metaText;
}

function renderLiveStatus() {
  const dict = getDict();
  const updatedEl = document.getElementById("status-updated");
  const mcpRow = document.getElementById("live-mcp-row");
  const mcpUrlEl = document.getElementById("live-mcp-url");

  const displayDate =
    lastSnapshot && typeof lastSnapshot.updatedAt === "number"
      ? new Date(lastSnapshot.updatedAt)
      : lastLoadedDate;
  if (updatedEl) {
    updatedEl.textContent = displayDate ? `${dict.updatedAt} ${formatClock(displayDate)}` : "";
  }

  if (snapshotMissing || !lastSnapshot) {
    setTile("status-service", "info", dict.snapshotPending, dict.snapshotPendingMeta);
    setTile("status-oauth", "idle", dict.oauthOffline, dict.oauthOfflineMeta);
    setTile("status-pairing", "idle", dict.pairingOffline, dict.pairingOfflineMeta);
    setTile("status-mcp", "idle", dict.mcpOffline, dict.mcpOfflineMeta);
    if (mcpRow) mcpRow.classList.add("hidden");
    return;
  }

  const snap = lastSnapshot;
  const svc = snap.service || {};
  const oauth = snap.oauth || {};
  const mcp = snap.mcp || {};
  const port = typeof snap.remotePort === "number" ? snap.remotePort : state.remotePort;

  if (svc.ok !== true) {
    setTile("status-service", "idle", dict.serviceOffline, `${dict.serviceMetaPort} ${port} · ${dict.serviceOfflineMeta}`);
    setTile("status-oauth", "idle", dict.oauthOffline, dict.oauthOfflineMeta);
    setTile("status-pairing", "idle", dict.pairingOffline, dict.pairingOfflineMeta);
    setTile("status-mcp", "idle", dict.mcpOffline, dict.mcpOfflineMeta);
    if (mcpRow) mcpRow.classList.add("hidden");
    return;
  }

  // 1. Local OAuth Service tile
  const versionTag = typeof svc.version === "string" && svc.version ? ` v${svc.version}` : "";
  const serviceMetaParts = [`${dict.serviceMetaPort} ${port}`];
  if (svc.readOnlyMode) serviceMetaParts.push(dict.serviceMetaReadOnly);
  if (svc.keychainAccess === true) serviceMetaParts.push(dict.serviceMetaKeychain);
  setTile("status-service", "ok", `${dict.serviceOnline}${versionTag}`, serviceMetaParts.join(" · "));

  // 2. Gemini App OAuth Authorization tile
  const pairedClients = typeof oauth.pairedClients === "number" ? oauth.pairedClients : null;
  const activeFamilies = typeof oauth.activeTokenFamilies === "number" ? oauth.activeTokenFamilies : null;
  const clientNames = Array.isArray(oauth.clientNames) ? oauth.clientNames.filter((n) => typeof n === "string" && n) : [];
  const authorized = oauth.authorized === true || (pairedClients !== null && pairedClients > 0);
  const lastErr = oauth.lastOAuthError && typeof oauth.lastOAuthError === "object" ? oauth.lastOAuthError : null;
  const errText =
    lastErr && typeof lastErr.error === "string"
      ? `${dict.oauthRecentErr}: ${lastErr.status ?? ""} ${lastErr.error}`.trim()
      : "";

  if (authorized) {
    const metaParts = [];
    if (pairedClients !== null) {
      const namesSuffix = clientNames.length > 0 ? ` (${clientNames.join(", ")})` : "";
      metaParts.push(`${pairedClients} ${dict.oauthClientsUnit}${namesSuffix}`);
    }
    if (activeFamilies !== null) {
      metaParts.push(`${dict.oauthFamilies}: ${activeFamilies}`);
    }
    if (errText) metaParts.push(errText);
    setTile("status-oauth", "ok", dict.oauthAuthorized, metaParts.join(" · "));
  } else if (oauth.pairingState === "OPEN") {
    const rem = formatRemaining(oauth.pairingExpiresAt);
    const metaParts = [];
    if (rem) metaParts.push(`${dict.pairingOpenMeta} ${rem}`);
    if (errText) metaParts.push(errText);
    setTile("status-oauth", "pairing", dict.oauthWaiting, metaParts.join(" · ") || dict.pairingOpenHint);
  } else if (oauth.pairingState === "LOCKED") {
    setTile("status-oauth", "error", dict.oauthLocked, errText || dict.oauthLockedMeta);
  } else {
    setTile("status-oauth", "warn", dict.oauthUnpaired, errText ? `${dict.oauthUnpairedMeta} · ${errText}` : dict.oauthUnpairedMeta);
  }

  // 3. Pairing Window tile
  if (oauth.pairingState === "OPEN") {
    const rem = formatRemaining(oauth.pairingExpiresAt);
    const title = rem ? `${dict.pairingOpen}（${dict.pairingOpenMeta} ${rem}）` : dict.pairingOpen;
    setTile("status-pairing", "pairing", title, dict.pairingOpenHint);
  } else if (oauth.pairingState === "LOCKED") {
    setTile("status-pairing", "error", dict.pairingLocked, dict.oauthLockedMeta);
  } else {
    setTile(
      "status-pairing",
      authorized ? "ok" : "info",
      dict.pairingClosed,
      authorized ? dict.pairingClosedPairedMeta : dict.pairingClosedUnpairedMeta
    );
  }

  // 4. MCP Connection & Session tile
  const activeSessions = typeof mcp.activeSessions === "number" ? mcp.activeSessions : 0;
  const activeTasks = typeof mcp.activeTasks === "number" ? mcp.activeTasks : 0;
  const activeProcesses = typeof mcp.activeProcesses === "number" ? mcp.activeProcesses : 0;
  if (activeSessions > 0) {
    setTile(
      "status-mcp",
      "ok",
      `${dict.mcpConnected} (${activeSessions} ${dict.mcpSessionsUnit})`,
      `${dict.mcpTasks}: ${activeTasks} · ${dict.mcpProcs}: ${activeProcesses}`
    );
  } else if (authorized) {
    setTile("status-mcp", "info", dict.mcpReadyAuthed, dict.mcpReadyAuthedMeta);
  } else {
    setTile("status-mcp", "warn", dict.mcpNotConnected, dict.mcpNotConnectedMeta);
  }

  // 5. Live MCP URL copy bar
  if (mcpRow && mcpUrlEl) {
    if (typeof mcp.mcpUrl === "string" && mcp.mcpUrl) {
      mcpUrlEl.textContent = mcp.mcpUrl;
      mcpRow.classList.remove("hidden");
    } else {
      mcpRow.classList.add("hidden");
    }
  }
}

function loadLiveStatusScript() {
  return new Promise((resolve) => {
    const existing = document.getElementById("gu-live-status-script");
    if (existing) existing.remove();

    const script = document.createElement("script");
    script.id = "gu-live-status-script";
    script.src = `live-status.js?t=${Date.now()}`;
    script.async = true;
    script.onload = () => {
      const snap = window.__GEMINI_USE_LIVE_STATUS__;
      if (snap && typeof snap === "object") {
        lastSnapshot = snap;
        snapshotMissing = false;
      } else {
        snapshotMissing = true;
      }
      lastLoadedDate = new Date();
      renderLiveStatus();
      resolve();
    };
    script.onerror = () => {
      snapshotMissing = true;
      lastLoadedDate = new Date();
      renderLiveStatus();
      resolve();
    };
    document.head.appendChild(script);
  });
}

function isPageVisible() {
  if (document.hidden) return false;
  if (window.magpie && window.magpie.visible === false) return false;
  return true;
}

function startStatusPolling() {
  void loadLiveStatusScript();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (isPageVisible()) {
      void loadLiveStatusScript();
    }
  }, POLL_INTERVAL_MS);

  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    if (lastSnapshot?.oauth?.pairingState === "OPEN" && isPageVisible()) {
      renderLiveStatus();
    }
  }, 1000);
}

function scheduleFollowUpStatusRefreshes() {
  setTimeout(() => void loadLiveStatusScript(), 2000);
  setTimeout(() => void loadLiveStatusScript(), 4500);
}

function buildOptionsPayload() {
  const payload = {
    launchMode: state.launchMode,
    autoStart: state.autoStart,
    funnelPort: state.funnelPort,
    remotePort: state.remotePort,
    readOnlyMode: state.readOnlyMode,
  };
  if (typeof state.pairTriggerAt === "number" && state.pairTriggerAt > 0) {
    payload.pairTriggerAt = state.pairTriggerAt;
  }
  if (typeof state.revokeTriggerAt === "number" && state.revokeTriggerAt > 0) {
    payload.revokeTriggerAt = state.revokeTriggerAt;
    payload.revokeReopenPair = Boolean(state.revokeReopenPair);
  }
  return payload;
}

function scheduleSaveOptions(delayMs = 1100) {
  const statusEl = document.getElementById("save-status");
  const dict = getDict();
  statusEl.textContent = dict.saving;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      if (window.magpie?.options?.set) {
        await window.magpie.options.set(buildOptionsPayload());
      }
      statusEl.textContent = getDict().saved;
      scheduleFollowUpStatusRefreshes();
    } catch {
      statusEl.textContent = "";
    }
  }, delayMs);
}

async function copyText(text) {
  if (typeof window.magpie?.copy === "function") {
    await window.magpie.copy(text);
    return;
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
  }
}

function bindEvents() {
  const refreshBtn = document.getElementById("btn-refresh-status");
  refreshBtn.addEventListener("click", () => {
    void loadLiveStatusScript();
  });

  document.addEventListener("visibilitychange", () => {
    if (isPageVisible()) {
      void loadLiveStatusScript();
    }
  });

  if (typeof window.magpie?.onVisibility === "function") {
    window.magpie.onVisibility((visible) => {
      if (visible) {
        void loadLiveStatusScript();
      }
    });
  }

  const autoStartEl = document.getElementById("opt-autostart");
  autoStartEl.addEventListener("change", () => {
    state.autoStart = Boolean(autoStartEl.checked);
    if (state.autoStart) {
      state.launchMode = "managed";
      renderModeState();
    }
    scheduleSaveOptions();
  });

  const manualModeEl = document.getElementById("opt-manual-mode");
  manualModeEl.addEventListener("change", () => {
    state.launchMode = manualModeEl.checked ? "manual" : "managed";
    renderModeState();
    scheduleSaveOptions();
  });

  const pairBtn = document.getElementById("btn-pair-now");
  const revokePairBtn = document.getElementById("btn-revoke-pair");
  const revokeOnlyBtn = document.getElementById("btn-revoke-only");
  const pairFeedback = document.getElementById("pair-feedback");

  pairBtn.addEventListener("click", () => {
    state.launchMode = "managed";
    state.autoStart = true;
    state.pairTriggerAt = Date.now();
    state.revokeTriggerAt = undefined;
    autoStartEl.checked = true;
    renderModeState();
    pairFeedback.textContent = getDict().pairTriggered;
    scheduleSaveOptions(1100);
  });

  revokePairBtn.addEventListener("click", () => {
    state.launchMode = "managed";
    state.autoStart = true;
    state.revokeTriggerAt = Date.now();
    state.revokeReopenPair = true;
    state.pairTriggerAt = undefined;
    autoStartEl.checked = true;
    renderModeState();
    pairFeedback.textContent = getDict().revokePairTriggered;
    scheduleSaveOptions(1100);
  });

  revokeOnlyBtn.addEventListener("click", () => {
    state.revokeTriggerAt = Date.now();
    state.revokeReopenPair = false;
    state.pairTriggerAt = undefined;
    pairFeedback.textContent = getDict().revokeOnlyTriggered;
    scheduleSaveOptions(1100);
  });

  const funnelEl = document.getElementById("opt-funnel-port");
  const remoteEl = document.getElementById("opt-remote-port");
  const roEl = document.getElementById("opt-readonly");

  funnelEl.addEventListener("change", () => {
    const val = Number(funnelEl.value);
    if (val === 443 || val === 8443 || val === 10000) {
      state.funnelPort = val;
      renderCommands();
      scheduleSaveOptions();
    }
  });

  remoteEl.addEventListener("change", () => {
    const val = Number(remoteEl.value);
    if (Number.isInteger(val) && val >= 1024 && val <= 65535) {
      state.remotePort = val;
      renderCommands();
      scheduleSaveOptions();
      scheduleFollowUpStatusRefreshes();
    } else {
      remoteEl.value = String(state.remotePort);
    }
  });

  roEl.addEventListener("change", () => {
    state.readOnlyMode = Boolean(roEl.checked);
    scheduleSaveOptions();
  });

  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      state.platform = btn.getAttribute("data-platform") || "unix";
      renderCommands();
    });
  });

  document.querySelectorAll(".copy-btn[data-target]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetId = btn.getAttribute("data-target");
      const text = targetId ? document.getElementById(targetId)?.textContent || "" : "";
      if (!text) return;
      try {
        await copyText(text);
        btn.textContent = getDict().copied;
        setTimeout(() => {
          btn.textContent = getDict().copy;
        }, 1200);
      } catch {
        // Clipboard unavailable
      }
    });
  });
}

async function init() {
  bindEvents();
  if (window.magpie?.ready) {
    await window.magpie.ready;
    if (window.magpie.theme?.lang) {
      state.lang = pickLang(window.magpie.theme.lang);
    }
    if (typeof window.magpie.onTheme === "function") {
      window.magpie.onTheme((theme) => {
        if (theme?.lang) {
          state.lang = pickLang(theme.lang);
          applyTranslations();
        }
      });
    }
    if (window.magpie.options?.get) {
      const saved = await window.magpie.options.get();
      if (saved && typeof saved === "object") {
        if (saved.launchMode === "managed" || saved.launchMode === "manual") {
          state.launchMode = saved.launchMode;
        }
        if (typeof saved.autoStart === "boolean") {
          state.autoStart = saved.autoStart;
        }
        if (typeof saved.pairTriggerAt === "number" && saved.pairTriggerAt > 0) {
          state.pairTriggerAt = saved.pairTriggerAt;
        }
        if (typeof saved.revokeTriggerAt === "number" && saved.revokeTriggerAt > 0) {
          state.revokeTriggerAt = saved.revokeTriggerAt;
        }
        if (typeof saved.revokeReopenPair === "boolean") {
          state.revokeReopenPair = saved.revokeReopenPair;
        }
        if (saved.funnelPort === 443 || saved.funnelPort === 8443 || saved.funnelPort === 10000) {
          state.funnelPort = saved.funnelPort;
        }
        if (
          typeof saved.remotePort === "number" &&
          Number.isInteger(saved.remotePort) &&
          saved.remotePort >= 1024 &&
          saved.remotePort <= 65535
        ) {
          state.remotePort = saved.remotePort;
        }
        if (typeof saved.readOnlyMode === "boolean") {
          state.readOnlyMode = saved.readOnlyMode;
        }
      }
    }
  }

  document.getElementById("opt-autostart").checked = state.autoStart;
  document.getElementById("opt-funnel-port").value = String(state.funnelPort);
  document.getElementById("opt-remote-port").value = String(state.remotePort);
  document.getElementById("opt-readonly").checked = state.readOnlyMode;
  applyTranslations();
  renderModeState();
  renderCommands();
  startStatusPolling();
}

void init();
