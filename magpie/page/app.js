const I18N = {
  zh: {
    title: "Gemini Use · Tailscale 远程接入",
    subtitle: "默认通过 Magpie 沙盒托管运行 Tailscale Funnel + OAuth 2.0 远程服务，已支持原生钥匙串、SSH 与 Git 远端访问。",
    badgeMode: "Magpie 沙盒默认托管",
    badgeOAuth: "Tailscale Funnel + OAuth 2.0",
    badgeTools: "5 个 CQRS / 运维工具",
    statusTitle: "实时连接与配对状态",
    refreshBtn: "刷新状态",
    refreshingBtn: "刷新中…",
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
    mcpProxyTitle: "第三方 MCP 纳管",
    mcpProxyHint: "将第三方 HTTP 或本地 stdio MCP 纳管进 gemini-use，供 Gemini App 直接调用。密钥仅通过本机临时浏览器配置页直接写入 config.yaml（0600 权限），不经过 Magpie 选项存储。",
    mcpProxyOpenEditorBtn: "新增 / 管理第三方 MCP（浏览器安全编辑）",
    mcpProxyReconnectAllBtn: "全部重连",
    mcpProxyColId: "服务 ID",
    mcpProxyColTransport: "类型",
    mcpProxyColStatus: "连接与工具数",
    mcpProxyColActions: "操作",
    mcpProxyEmpty: "尚未纳管第三方 MCP，点击上方按钮在浏览器中安全新增",
    mcpProxyExposureGrouped: "grouped · 热重载即用",
    mcpProxyExposureFlat: "flat · 新增后需刷新会话",
    mcpProxyExposureUnknown: "暴露模式：待检测",
    mcpProxyServersUnit: "个服务",
    mcpProxyToolsUnit: "个工具",
    mcpProxyConnected: "已连接",
    mcpProxyDisabled: "已禁用",
    mcpProxyFailed: "连接失败",
    mcpProxyOffline: "未连接 / 守护未运行",
    mcpProxyEnable: "启用",
    mcpProxyDisable: "禁用",
    mcpProxyReconnect: "重连",
    mcpProxyEdit: "编辑",
    mcpProxyTriggeredEditor: "正在启动本机临时配置页并在浏览器打开…",
    mcpProxyTriggeredToggle: "正在更新启用状态并热重载下游 MCP…",
    mcpProxyTriggeredReconnect: "正在触发下游 MCP 重连…",
    auditTitle: "实时工具调用与审计日志",
    auditFilterAll: "全部",
    auditFilterWrite: "仅写入/执行",
    auditFilterIssues: "拒绝/异常",
    auditKpi24h: "近 24 小时调用",
    auditKpiRW: "读 / 写调用分布",
    auditKpiIssues: "拒绝 / 异常",
    auditKpiAvg: "平均耗时",
    auditTotalPrefix: "窗口累计",
    auditCallsUnit: "次",
    auditReadLabel: "读",
    auditWriteLabel: "写",
    auditDeniedLabel: "拒绝",
    auditErrorLabel: "异常",
    auditLastCallPrefix: "最近调用",
    auditNoCallsYet: "尚无记录",
    auditColTime: "时间",
    auditColAction: "工具动作",
    auditColTier: "层级",
    auditColResult: "结果",
    auditColDuration: "耗时",
    auditTierRead: "只读",
    auditTierWrite: "写入",
    auditResAllow: "放行",
    auditResDeny: "拒绝",
    auditResErr: "异常",
    auditEmpty: "暂无工具调用审计记录",
    auditEmptyFiltered: "当前筛选条件下无匹配记录",
    auditPrevPage: "上一页",
    auditNextPage: "下一页",
    auditPageSizeUnit: "条/页",
    auditPagePrefix: "第",
    auditPageSuffix: "页",
    auditShowingUnit: "条",
    auditCappedPrefix: "显示最近",
    storageTitle: "本地数据库与存储占用",
    storageTotalPrefix: "总占用",
    storageTasksDb: "任务与进程 DB (tasks.db)",
    storageOAuthDb: "OAuth 凭证 DB (oauth.db)",
    storageLogs: "审计与任务日志",
    storageCleanable: "可安全清理估算",
    storageRunning: "运行中",
    storageFinished: "历史任务",
    storageStopped: "已停进程",
    storageActiveClients: "活跃客户端",
    storageRevokedClients: "已吊销",
    storageOAuthAudit: "OAuth 审计",
    storageAuditFile: "审计日志",
    storageTaskLogs: "任务日志",
    storageCleanableFiles: "可删日志",
    storageProtectedPrefix: "核心受保护",
    storageVacuumHint: "含 DB 历史行 VACUUM 回收",
    cleanupAllBtn: "一键清理全部历史数据",
    cleanupAuditBtn: "仅清空审计日志",
    cleanupDbBtn: "仅清理历史任务 / DB 并压缩",
    cleanupTriggeredAll: "已触发清理全部历史数据，插件宿主将在数秒内完成并刷新占用…",
    cleanupTriggeredAudit: "已触发清空工具审计日志，插件宿主将在数秒内完成并刷新…",
    cleanupTriggeredDb: "已触发清理历史任务/DB 并执行 VACUUM 压缩，插件宿主将在数秒内完成…",
    cleanupDonePrefix: "上次清理完成",
    cleanupFreedLabel: "释放空间",
    cleanupDetailTasks: "历史任务",
    cleanupDetailProcs: "已停进程",
    cleanupDetailLogs: "日志文件",
    cleanupDetailOAuth: "OAuth 历史行",
    cleanupFailedPrefix: "清理失败",
    storageSafetyNote: "安全保护：清理仅删除已结束任务/进程记录、历史日志、工具审计日志及已过期/吊销的 OAuth 历史并执行 SQLite VACUUM，绝不影响当前活跃的 OAuth 授权、配置文件与运行中任务。",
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
    refreshingBtn: "Refreshing...",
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
    mcpProxyTitle: "Third-Party MCP Onboarding",
    mcpProxyHint: "Mount third-party HTTP or local stdio MCP servers into gemini-use for Gemini App. Secrets are written directly to config.yaml (0600) via an ephemeral local browser editor, never stored in Magpie options.",
    mcpProxyOpenEditorBtn: "Add / Manage MCPs (Secure Browser Editor)",
    mcpProxyReconnectAllBtn: "Reconnect All",
    mcpProxyColId: "Server ID",
    mcpProxyColTransport: "Transport",
    mcpProxyColStatus: "Status & Tools",
    mcpProxyColActions: "Actions",
    mcpProxyEmpty: "No third-party MCP servers configured yet. Use the button above to add one.",
    mcpProxyExposureGrouped: "grouped · instant hot-reload",
    mcpProxyExposureFlat: "flat · session refresh needed",
    mcpProxyExposureUnknown: "Exposure: pending",
    mcpProxyServersUnit: "server(s)",
    mcpProxyToolsUnit: "tool(s)",
    mcpProxyConnected: "Connected",
    mcpProxyDisabled: "Disabled",
    mcpProxyFailed: "Error",
    mcpProxyOffline: "Disconnected / Offline",
    mcpProxyEnable: "Enable",
    mcpProxyDisable: "Disable",
    mcpProxyReconnect: "Reconnect",
    mcpProxyEdit: "Edit",
    mcpProxyTriggeredEditor: "Opening ephemeral local MCP editor in your browser...",
    mcpProxyTriggeredToggle: "Updating server state and hot-reloading...",
    mcpProxyTriggeredReconnect: "Triggering downstream MCP reconnect...",
    auditTitle: "Live Tool Calls & Audit Logs",
    auditFilterAll: "All",
    auditFilterWrite: "Write / Exec",
    auditFilterIssues: "Denied / Errors",
    auditKpi24h: "Calls (24h)",
    auditKpiRW: "Read / Write Split",
    auditKpiIssues: "Denied / Errors",
    auditKpiAvg: "Avg Latency",
    auditTotalPrefix: "Window total",
    auditCallsUnit: "calls",
    auditReadLabel: "Read",
    auditWriteLabel: "Write",
    auditDeniedLabel: "Denied",
    auditErrorLabel: "Error",
    auditLastCallPrefix: "Last call",
    auditNoCallsYet: "No calls yet",
    auditColTime: "Time",
    auditColAction: "Action",
    auditColTier: "Tier",
    auditColResult: "Result",
    auditColDuration: "Duration",
    auditTierRead: "read",
    auditTierWrite: "write",
    auditResAllow: "allow",
    auditResDeny: "deny",
    auditResErr: "error",
    auditEmpty: "No tool audit entries recorded yet",
    auditEmptyFiltered: "No entries match the active filter",
    auditPrevPage: "Prev",
    auditNextPage: "Next",
    auditPageSizeUnit: "/ page",
    auditPagePrefix: "Page",
    auditPageSuffix: "",
    auditShowingUnit: "items",
    auditCappedPrefix: "latest",
    storageTitle: "Local DB & Storage Usage",
    storageTotalPrefix: "Total",
    storageTasksDb: "Tasks & Processes DB (tasks.db)",
    storageOAuthDb: "OAuth Credentials DB (oauth.db)",
    storageLogs: "Audit & Task Logs",
    storageCleanable: "Safe to Clean",
    storageRunning: "running",
    storageFinished: "finished",
    storageStopped: "stopped",
    storageActiveClients: "active clients",
    storageRevokedClients: "revoked",
    storageOAuthAudit: "OAuth audit",
    storageAuditFile: "Audit",
    storageTaskLogs: "Task logs",
    storageCleanableFiles: "cleanable files",
    storageProtectedPrefix: "Protected core",
    storageVacuumHint: "plus SQLite VACUUM reclaim",
    cleanupAllBtn: "Clean All Cleanable History",
    cleanupAuditBtn: "Clear Audit Logs Only",
    cleanupDbBtn: "Prune History DB & VACUUM",
    cleanupTriggeredAll: "Triggered full history cleanup; plugin host will finish and refresh in a few seconds...",
    cleanupTriggeredAudit: "Triggered audit log cleanup; plugin host will finish and refresh shortly...",
    cleanupTriggeredDb: "Triggered DB history prune & VACUUM; plugin host will finish and refresh shortly...",
    cleanupDonePrefix: "Last cleanup finished",
    cleanupFreedLabel: "Freed",
    cleanupDetailTasks: "tasks",
    cleanupDetailProcs: "processes",
    cleanupDetailLogs: "log files",
    cleanupDetailOAuth: "OAuth history rows",
    cleanupFailedPrefix: "Cleanup failed",
    storageSafetyNote: "Safety: cleanup removes only finished task/process rows, historical logs, tool audit logs, and expired/revoked OAuth history with SQLite VACUUM. Active OAuth credentials, config files, and running tasks are never touched.",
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
  auditFilter: "all",
  auditPage: 1,
  auditPageSize: 10,
  launchMode: "managed",
  autoStart: true,
  pairTriggerAt: undefined,
  revokeTriggerAt: undefined,
  revokeReopenPair: false,
  cleanupTriggerAt: undefined,
  cleanupScope: "all",
  mcpActionTriggerAt: undefined,
  mcpActionKind: undefined,
  mcpActionServerId: undefined,
  mcpActionEnabled: undefined,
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
let pendingCleanupSince = 0;
let pendingMcpActionSince = 0;
let loadSeq = 0;
let isLoadingStatus = false;
let consecutiveLoadErrors = 0;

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
  const pageSizeEl = document.getElementById("audit-page-size");
  if (pageSizeEl) {
    Array.from(pageSizeEl.options).forEach((opt) => {
      opt.textContent = `${opt.value} ${dict.auditPageSizeUnit}`;
    });
  }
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

function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "--";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatAuditTime(isoStr) {
  if (typeof isoStr !== "string" || !isoStr) return "--";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr.slice(0, 19);
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mo}-${dd} ${formatClock(d)}`;
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function setTile(tileId, tileState, titleText, metaText) {
  const tile = document.getElementById(tileId);
  const textEl = document.getElementById(`${tileId}-text`);
  const metaEl = document.getElementById(`${tileId}-meta`);
  if (tile) tile.setAttribute("data-state", tileState);
  if (textEl) textEl.textContent = titleText;
  if (metaEl) metaEl.textContent = metaText;
}

function renderAuditSection(snap) {
  const dict = getDict();
  const audit = snap && typeof snap.audit === "object" ? snap.audit : null;
  const tbody = document.getElementById("audit-tbody");
  const topRow = document.getElementById("audit-top-actions");
  const pageInfoEl = document.getElementById("audit-page-info");
  const prevBtn = document.getElementById("btn-audit-prev");
  const nextBtn = document.getElementById("btn-audit-next");

  if (!audit) {
    setText("audit-kpi-24h", "--");
    setText("audit-kpi-24h-meta", "");
    setText("audit-kpi-rw", "--");
    setText("audit-kpi-rw-meta", "");
    setText("audit-kpi-issues", "--");
    setText("audit-kpi-issues-meta", "");
    setText("audit-kpi-avg", "--");
    setText("audit-kpi-avg-meta", "");
    if (pageInfoEl) pageInfoEl.textContent = "";
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (topRow) {
      topRow.replaceChildren();
      topRow.classList.add("hidden");
    }
    if (tbody) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.className = "audit-empty";
      td.textContent = dict.auditEmpty;
      tr.appendChild(td);
      tbody.replaceChildren(tr);
    }
    return;
  }

  const last24h = typeof audit.last24hCalls === "number" ? audit.last24hCalls : 0;
  const totalParsed = typeof audit.totalParsed === "number" ? audit.totalParsed : 0;
  const readCalls = typeof audit.readCalls === "number" ? audit.readCalls : 0;
  const writeCalls = typeof audit.writeCalls === "number" ? audit.writeCalls : 0;
  const deniedCalls = typeof audit.deniedCalls === "number" ? audit.deniedCalls : 0;
  const errorCalls = typeof audit.errorCalls === "number" ? audit.errorCalls : 0;
  const avgMs = typeof audit.avgDurationMs === "number" ? audit.avgDurationMs : 0;

  setText("audit-kpi-24h", `${last24h}`);
  setText("audit-kpi-24h-meta", `${dict.auditTotalPrefix}: ${totalParsed} ${dict.auditCallsUnit}`);
  setText("audit-kpi-rw", `${readCalls} / ${writeCalls}`);
  setText("audit-kpi-rw-meta", `${dict.auditReadLabel} ${readCalls} · ${dict.auditWriteLabel} ${writeCalls}`);
  setText("audit-kpi-issues", `${deniedCalls} / ${errorCalls}`);
  setText("audit-kpi-issues-meta", `${dict.auditDeniedLabel} ${deniedCalls} · ${dict.auditErrorLabel} ${errorCalls}`);
  setText("audit-kpi-avg", totalParsed > 0 ? `${avgMs} ms` : "--");
  setText(
    "audit-kpi-avg-meta",
    audit.lastCallAt ? `${dict.auditLastCallPrefix}: ${formatAuditTime(audit.lastCallAt)}` : dict.auditNoCallsYet
  );

  if (topRow) {
    const topActions = Array.isArray(audit.topActions) ? audit.topActions : [];
    if (topActions.length === 0) {
      topRow.replaceChildren();
      topRow.classList.add("hidden");
    } else {
      const pills = topActions.map((item) => {
        const span = document.createElement("span");
        span.className = "audit-pill";
        span.textContent = `${item.action} ×${item.count} (${item.avgDurationMs}ms)`;
        return span;
      });
      topRow.replaceChildren(...pills);
      topRow.classList.remove("hidden");
    }
  }

  if (tbody) {
    const allEntries = Array.isArray(audit.recent) ? audit.recent : [];
    const filtered = allEntries.filter((entry) => {
      if (state.auditFilter === "write") return entry.tier === "write";
      if (state.auditFilter === "issues") return entry.decision === "deny" || entry.isError === true;
      return true;
    });

    const pageSize = Math.max(1, Number(state.auditPageSize) || 10);
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    if (state.auditPage > totalPages) state.auditPage = totalPages;
    if (state.auditPage < 1) state.auditPage = 1;

    if (prevBtn) prevBtn.disabled = filtered.length === 0 || state.auditPage <= 1;
    if (nextBtn) nextBtn.disabled = filtered.length === 0 || state.auditPage >= totalPages;

    if (pageInfoEl) {
      if (filtered.length === 0) {
        pageInfoEl.textContent = `0 ${dict.auditShowingUnit}`;
      } else {
        const pageLabel = `${dict.auditPagePrefix} ${state.auditPage} / ${totalPages}${dict.auditPageSuffix ? ` ${dict.auditPageSuffix}` : ""}`;
        const cappedNote =
          totalParsed > allEntries.length && state.auditFilter === "all"
            ? `（${dict.auditCappedPrefix} ${allEntries.length} / ${totalParsed}）`
            : "";
        pageInfoEl.textContent = `${pageLabel} · ${filtered.length} ${dict.auditShowingUnit}${cappedNote}`;
      }
    }

    if (filtered.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.className = "audit-empty";
      td.textContent = allEntries.length === 0 ? dict.auditEmpty : dict.auditEmptyFiltered;
      tr.appendChild(td);
      tbody.replaceChildren(tr);
      return;
    }

    const startIdx = (state.auditPage - 1) * pageSize;
    const pageItems = filtered.slice(startIdx, startIdx + pageSize);

    const rows = pageItems.map((entry) => {
      const tr = document.createElement("tr");

      const tdTime = document.createElement("td");
      tdTime.className = "audit-time-cell";
      tdTime.textContent = formatAuditTime(entry.ts);
      tr.appendChild(tdTime);

      const tdAction = document.createElement("td");
      tdAction.className = "audit-action-cell";
      tdAction.textContent = entry.action || "--";
      tr.appendChild(tdAction);

      const tdTier = document.createElement("td");
      const tierTag = document.createElement("span");
      const isWrite = entry.tier === "write";
      tierTag.className = `tag ${isWrite ? "tag-write" : "tag-read"}`;
      tierTag.textContent = isWrite ? dict.auditTierWrite : dict.auditTierRead;
      tdTier.appendChild(tierTag);
      tr.appendChild(tdTier);

      const tdRes = document.createElement("td");
      const resTag = document.createElement("span");
      if (entry.decision === "deny") {
        resTag.className = "tag tag-deny";
        resTag.textContent = entry.reasonCode ? `${dict.auditResDeny} (${entry.reasonCode})` : dict.auditResDeny;
      } else if (entry.isError) {
        resTag.className = "tag tag-err";
        resTag.textContent = dict.auditResErr;
      } else {
        resTag.className = "tag tag-allow";
        resTag.textContent = dict.auditResAllow;
      }
      tdRes.appendChild(resTag);
      tr.appendChild(tdRes);

      const tdDur = document.createElement("td");
      tdDur.className = "audit-dur-cell";
      tdDur.textContent = `${typeof entry.durationMs === "number" ? entry.durationMs : 0} ms`;
      tr.appendChild(tdDur);

      return tr;
    });
    tbody.replaceChildren(...rows);
  }
}

function renderStorageSection(snap) {
  const dict = getDict();
  const storage = snap && typeof snap.storage === "object" ? snap.storage : null;
  const feedbackEl = document.getElementById("cleanup-feedback");

  if (!storage) {
    setText("storage-total-badge", "--");
    setText("storage-tasks-db", "--");
    setText("storage-tasks-db-meta", "");
    setText("storage-oauth-db", "--");
    setText("storage-oauth-db-meta", "");
    setText("storage-logs", "--");
    setText("storage-logs-meta", "");
    setText("storage-cleanable", "--");
    setText("storage-cleanable-meta", "");
    return;
  }

  const bd = storage.breakdown || {};
  const counts = storage.counts || {};
  const logsTotal = (bd.auditLogsBytes || 0) + (bd.taskLogsBytes || 0);

  setText("storage-total-badge", `${dict.storageTotalPrefix}: ${formatBytes(storage.totalBytes)}`);
  setText("storage-tasks-db", formatBytes(bd.tasksDbBytes));
  setText(
    "storage-tasks-db-meta",
    `${dict.storageRunning} ${counts.runningTasks || 0} · ${dict.storageFinished} ${counts.finishedTasks || 0} · ${dict.storageStopped} ${counts.stoppedProcesses || 0}`
  );

  setText("storage-oauth-db", formatBytes(bd.oauthDbBytes));
  setText(
    "storage-oauth-db-meta",
    `${dict.storageActiveClients} ${counts.activeOAuthClients || 0} · ${dict.storageRevokedClients} ${counts.revokedOAuthClients || 0} · ${dict.storageOAuthAudit} ${counts.oauthAuditRows || 0}`
  );

  setText("storage-logs", formatBytes(logsTotal));
  setText(
    "storage-logs-meta",
    `${dict.storageAuditFile} ${formatBytes(bd.auditLogsBytes)} · ${dict.storageTaskLogs} ${formatBytes(bd.taskLogsBytes)} (${dict.storageCleanableFiles}: ${counts.cleanableLogFiles || 0})`
  );

  setText("storage-cleanable", formatBytes(storage.cleanableBytes));
  setText(
    "storage-cleanable-meta",
    `${dict.storageProtectedPrefix} ${formatBytes(storage.protectedBytes)} · ${dict.storageVacuumHint}`
  );

  const lastCleanup = snap && typeof snap.lastCleanup === "object" ? snap.lastCleanup : null;
  if (feedbackEl && lastCleanup && typeof lastCleanup.at === "number") {
    if (lastCleanup.at >= pendingCleanupSince) {
      pendingCleanupSince = 0;
      const clock = formatClock(new Date(lastCleanup.at));
      if (lastCleanup.ok) {
        feedbackEl.className = "hint-sm cleanup-feedback-ok";
        feedbackEl.textContent = `${dict.cleanupDonePrefix} (${clock})：${dict.cleanupFreedLabel} ${formatBytes(lastCleanup.freedBytes)} · ${dict.cleanupDetailTasks} ${lastCleanup.deletedTasks || 0} · ${dict.cleanupDetailProcs} ${lastCleanup.deletedProcesses || 0} · ${dict.cleanupDetailLogs} ${lastCleanup.deletedLogFiles || 0} · ${dict.cleanupDetailOAuth} ${lastCleanup.prunedOAuthRows || 0}`;
      } else {
        feedbackEl.className = "hint-sm cleanup-feedback-err";
        feedbackEl.textContent = `${dict.cleanupFailedPrefix} (${clock}): ${lastCleanup.message || "unknown error"}`;
      }
    }
  }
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
    renderMcpProxySection(null);
    renderAuditSection(null);
    renderStorageSection(null);
    return;
  }

  const snap = lastSnapshot;
  // Third-party MCP summary, audit logs, and local DB storage are readable even when the OAuth daemon is offline
  renderMcpProxySection(snap);
  renderAuditSection(snap);
  renderStorageSection(snap);

  const svc = snap.service || {};
  const oauth = snap.oauth || {};
  const mcp = snap.mcp || {};
  const port = typeof snap.remotePort === "number" ? snap.remotePort : state.remotePort;

  if (svc.ok !== true) {
    const diagParts = [`${dict.serviceMetaPort} ${port}`];
    const rec = svc.reconcile && typeof svc.reconcile === "object" ? svc.reconcile : null;
    if (rec && rec.reason) {
      diagParts.push(rec.reason);
    } else if (rec && rec.action === "starting") {
      diagParts.push(state.lang === "zh" ? "正在自动拉起服务…" : "Starting service...");
    } else if (typeof svc.probeError === "string" && svc.probeError) {
      diagParts.push(`${svc.probeError} · ${dict.serviceOfflineMeta}`);
    } else {
      diagParts.push(dict.serviceOfflineMeta);
    }
    setTile("status-service", "idle", dict.serviceOffline, diagParts.join(" · "));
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

function loadLiveStatusScript(opts) {
  const manual = Boolean(opts && opts.manual);
  if (isLoadingStatus && !manual) {
    return Promise.resolve();
  }
  isLoadingStatus = true;

  const refreshBtn = document.getElementById("btn-refresh-status");
  if (manual && refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = getDict().refreshingBtn;
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      isLoadingStatus = false;
      if (manual && refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = getDict().refreshBtn;
      }
      if (ok) {
        consecutiveLoadErrors = 0;
        const snap = window.__GEMINI_USE_LIVE_STATUS__;
        if (snap && typeof snap === "object") {
          lastSnapshot = snap;
          snapshotMissing = false;
        } else if (!lastSnapshot) {
          snapshotMissing = true;
        }
      } else {
        consecutiveLoadErrors += 1;
        if (!lastSnapshot || consecutiveLoadErrors >= 2) {
          snapshotMissing = true;
        } else {
          setTimeout(() => void loadLiveStatusScript(), 800);
        }
      }
      lastLoadedDate = new Date();
      renderLiveStatus();
      resolve();
    };

    const existing = document.getElementById("gu-live-status-script");
    if (existing) existing.remove();

    const script = document.createElement("script");
    script.id = "gu-live-status-script";
    script.src = `live-status.js?t=${Date.now()}&n=${++loadSeq}`;
    script.async = true;
    script.onload = () => finish(true);
    script.onerror = () => finish(false);

    const timeoutId = setTimeout(() => finish(false), 4000);
    document.head.appendChild(script);
  });
}

function isPageVisible() {
  return !document.hidden;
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
  if (typeof state.cleanupTriggerAt === "number" && state.cleanupTriggerAt > 0) {
    payload.cleanupTriggerAt = state.cleanupTriggerAt;
    payload.cleanupScope = state.cleanupScope;
  }
  if (typeof state.mcpActionTriggerAt === "number" && state.mcpActionTriggerAt > 0 && state.mcpActionKind) {
    payload.mcpActionTriggerAt = state.mcpActionTriggerAt;
    payload.mcpActionKind = state.mcpActionKind;
    if (state.mcpActionServerId) payload.mcpActionServerId = state.mcpActionServerId;
    if (typeof state.mcpActionEnabled === "boolean") payload.mcpActionEnabled = state.mcpActionEnabled;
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

function triggerCleanup(scope) {
  const dict = getDict();
  const feedbackEl = document.getElementById("cleanup-feedback");
  const now = Date.now();
  state.cleanupScope = scope;
  state.cleanupTriggerAt = now;
  pendingCleanupSince = now;
  if (feedbackEl) {
    feedbackEl.className = "hint-sm";
    feedbackEl.textContent =
      scope === "audit"
        ? dict.cleanupTriggeredAudit
        : scope === "db"
          ? dict.cleanupTriggeredDb
          : dict.cleanupTriggeredAll;
  }
  scheduleSaveOptions(1100);
}

function triggerMcpAction(kind, opts) {
  const dict = getDict();
  const feedbackEl = document.getElementById("mcp-proxy-feedback");
  const now = Date.now();
  state.mcpActionTriggerAt = now;
  state.mcpActionKind = kind;
  state.mcpActionServerId = opts && opts.serverId ? opts.serverId : undefined;
  state.mcpActionEnabled = opts && typeof opts.enabled === "boolean" ? opts.enabled : undefined;
  pendingMcpActionSince = now;
  if (feedbackEl) {
    feedbackEl.className = "hint-sm";
    feedbackEl.textContent =
      kind === "open_editor"
        ? dict.mcpProxyTriggeredEditor
        : kind === "toggle"
          ? dict.mcpProxyTriggeredToggle
          : dict.mcpProxyTriggeredReconnect;
  }
  scheduleSaveOptions(600);
}

function renderMcpProxySection(snap) {
  const dict = getDict();
  const mcpProxy = snap && typeof snap.mcpProxy === "object" ? snap.mcpProxy : null;
  const exposureBadge = document.getElementById("mcp-proxy-exposure-badge");
  const toolsBadge = document.getElementById("mcp-proxy-tools-badge");
  const tbody = document.getElementById("mcp-proxy-tbody");
  const feedbackEl = document.getElementById("mcp-proxy-feedback");
  const openEditorBtn = document.getElementById("btn-mcp-open-editor");
  const readOnly = Boolean(state.readOnlyMode || snap?.service?.readOnlyMode);

  if (openEditorBtn) {
    openEditorBtn.disabled = readOnly;
  }

  const servers = mcpProxy && Array.isArray(mcpProxy.servers) ? mcpProxy.servers : [];
  const totalTools = mcpProxy && typeof mcpProxy.totalTools === "number" ? mcpProxy.totalTools : 0;

  if (exposureBadge) {
    if (mcpProxy?.toolExposure === "grouped") {
      exposureBadge.textContent = dict.mcpProxyExposureGrouped;
    } else if (mcpProxy?.toolExposure === "flat") {
      exposureBadge.textContent = dict.mcpProxyExposureFlat;
    } else {
      exposureBadge.textContent = dict.mcpProxyExposureUnknown;
    }
  }
  if (toolsBadge) {
    toolsBadge.textContent = `${servers.length} ${dict.mcpProxyServersUnit} · ${totalTools} ${dict.mcpProxyToolsUnit}`;
  }

  const lastAction = snap && typeof snap.lastMcpAction === "object" ? snap.lastMcpAction : null;
  if (feedbackEl && lastAction && typeof lastAction.at === "number" && lastAction.at >= pendingMcpActionSince) {
    pendingMcpActionSince = 0;
    const clock = formatClock(new Date(lastAction.at));
    feedbackEl.className = lastAction.ok ? "hint-sm cleanup-feedback-ok" : "hint-sm cleanup-feedback-err";
    feedbackEl.textContent = `${lastAction.message || ""} (${clock})`;
  }

  if (!tbody) return;
  if (servers.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "audit-empty";
    td.textContent = dict.mcpProxyEmpty;
    tr.appendChild(td);
    tbody.replaceChildren(tr);
    return;
  }

  const rows = servers.map((srv) => {
    const tr = document.createElement("tr");

    const tdId = document.createElement("td");
    tdId.className = "audit-action-cell";
    tdId.textContent = srv.id || "--";
    tr.appendChild(tdId);

    const tdTrans = document.createElement("td");
    const tTag = document.createElement("span");
    tTag.className = "tag tag-read";
    tTag.textContent = (srv.transport || "http").toUpperCase();
    tdTrans.appendChild(tTag);
    tr.appendChild(tdTrans);

    const tdStatus = document.createElement("td");
    const stTag = document.createElement("span");
    if (srv.enabled === false) {
      stTag.className = "tag tag-write";
      stTag.textContent = dict.mcpProxyDisabled;
    } else if (srv.connected) {
      stTag.className = "tag tag-allow";
      stTag.textContent = `${dict.mcpProxyConnected} · ${srv.toolCount || 0} ${dict.mcpProxyToolsUnit}`;
    } else if (srv.error) {
      stTag.className = "tag tag-err";
      stTag.textContent = dict.mcpProxyFailed;
    } else {
      stTag.className = "tag tag-write";
      stTag.textContent = dict.mcpProxyOffline;
    }
    tdStatus.appendChild(stTag);
    if (srv.error) {
      const errSpan = document.createElement("span");
      errSpan.className = "mcp-proxy-err";
      errSpan.textContent = srv.error;
      tdStatus.appendChild(errSpan);
    }
    tr.appendChild(tdStatus);

    const tdAct = document.createElement("td");
    const wrap = document.createElement("div");
    wrap.className = "mcp-proxy-actions";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "copy-btn";
    toggleBtn.disabled = readOnly;
    toggleBtn.textContent = srv.enabled === false ? dict.mcpProxyEnable : dict.mcpProxyDisable;
    toggleBtn.addEventListener("click", () => {
      triggerMcpAction("toggle", { serverId: srv.id, enabled: srv.enabled === false });
    });

    const reconBtn = document.createElement("button");
    reconBtn.type = "button";
    reconBtn.className = "copy-btn";
    reconBtn.textContent = dict.mcpProxyReconnect;
    reconBtn.addEventListener("click", () => {
      triggerMcpAction("reconnect", { serverId: srv.id });
    });

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "copy-btn";
    editBtn.disabled = readOnly;
    editBtn.textContent = dict.mcpProxyEdit;
    editBtn.addEventListener("click", () => {
      triggerMcpAction("open_editor", { serverId: srv.id });
    });

    wrap.append(toggleBtn, reconBtn, editBtn);
    tdAct.appendChild(wrap);
    tr.appendChild(tdAct);
    return tr;
  });
  tbody.replaceChildren(...rows);
}

function bindEvents() {
  const refreshBtn = document.getElementById("btn-refresh-status");
  refreshBtn.addEventListener("click", () => {
    void loadLiveStatusScript({ manual: true });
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

  const cleanupAllBtn = document.getElementById("btn-cleanup-all");
  const cleanupAuditBtn = document.getElementById("btn-cleanup-audit");
  const cleanupDbBtn = document.getElementById("btn-cleanup-db");
  if (cleanupAllBtn) cleanupAllBtn.addEventListener("click", () => triggerCleanup("all"));
  if (cleanupAuditBtn) cleanupAuditBtn.addEventListener("click", () => triggerCleanup("audit"));
  if (cleanupDbBtn) cleanupDbBtn.addEventListener("click", () => triggerCleanup("db"));

  const mcpOpenEditorBtn = document.getElementById("btn-mcp-open-editor");
  const mcpReconnectAllBtn = document.getElementById("btn-mcp-reconnect-all");
  if (mcpOpenEditorBtn) mcpOpenEditorBtn.addEventListener("click", () => triggerMcpAction("open_editor"));
  if (mcpReconnectAllBtn) mcpReconnectAllBtn.addEventListener("click", () => triggerMcpAction("reconnect"));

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
    renderMcpProxySection(lastSnapshot);
    scheduleSaveOptions();
  });

  document.querySelectorAll(".tab[data-platform]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab[data-platform]").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      state.platform = btn.getAttribute("data-platform") || "unix";
      renderCommands();
    });
  });

  document.querySelectorAll(".tab[data-audit-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab[data-audit-filter]").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      state.auditFilter = btn.getAttribute("data-audit-filter") || "all";
      state.auditPage = 1;
      renderAuditSection(lastSnapshot);
    });
  });

  const auditPrevBtn = document.getElementById("btn-audit-prev");
  const auditNextBtn = document.getElementById("btn-audit-next");
  const auditPageSizeEl = document.getElementById("audit-page-size");

  if (auditPrevBtn) {
    auditPrevBtn.addEventListener("click", () => {
      if (state.auditPage > 1) {
        state.auditPage -= 1;
        renderAuditSection(lastSnapshot);
      }
    });
  }

  if (auditNextBtn) {
    auditNextBtn.addEventListener("click", () => {
      state.auditPage += 1;
      renderAuditSection(lastSnapshot);
    });
  }

  if (auditPageSizeEl) {
    auditPageSizeEl.addEventListener("change", () => {
      const val = Number(auditPageSizeEl.value);
      if (val === 10 || val === 20 || val === 50) {
        state.auditPageSize = val;
        state.auditPage = 1;
        renderAuditSection(lastSnapshot);
      }
    });
  }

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
  startStatusPolling();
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
        if (typeof saved.cleanupTriggerAt === "number" && saved.cleanupTriggerAt > 0) {
          state.cleanupTriggerAt = saved.cleanupTriggerAt;
        }
        if (
          saved.cleanupScope === "all" ||
          saved.cleanupScope === "audit" ||
          saved.cleanupScope === "db"
        ) {
          state.cleanupScope = saved.cleanupScope;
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
        if (typeof saved.mcpActionTriggerAt === "number" && saved.mcpActionTriggerAt > 0) {
          state.mcpActionTriggerAt = saved.mcpActionTriggerAt;
        }
        if (
          saved.mcpActionKind === "open_editor" ||
          saved.mcpActionKind === "toggle" ||
          saved.mcpActionKind === "reconnect"
        ) {
          state.mcpActionKind = saved.mcpActionKind;
        }
        if (typeof saved.mcpActionServerId === "string" && saved.mcpActionServerId) {
          state.mcpActionServerId = saved.mcpActionServerId;
        }
        if (typeof saved.mcpActionEnabled === "boolean") {
          state.mcpActionEnabled = saved.mcpActionEnabled;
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
