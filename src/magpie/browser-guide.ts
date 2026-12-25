import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hardenPermissions } from "../transport/oauth-crypto.js";

export type TailscaleIssueKind =
  | "not_installed"
  | "not_signed_in"
  | "dns_or_https_disabled"
  | "funnel_acl_missing"
  | "approval_required"
  | "port_conflict"
  | "other";

export interface PairingGuidePayload {
  mcpUrl: string;
  passcode: string;
  expiresInSec: number;
  revokedPrevious?: boolean;
  revokedTokens?: number;
  revokedClients?: number;
  copiedToClipboard?: boolean;
}

export interface TailscaleSetupGuidePayload {
  issue: TailscaleIssueKind;
  summary: string;
  diagnostics: string[];
  approvalUrl?: string;
}

export interface BrowserGuideDeps {
  platform?: NodeJS.Platform;
  openTarget?: (target: string) => boolean | void;
  copyClipboard?: (text: string) => boolean;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function spawnDetached(
  file: string,
  args: readonly string[],
  stdinText?: string
): boolean {
  try {
    const child: ChildProcess = spawn(file, [...args], {
      stdio: stdinText !== undefined ? ["pipe", "ignore", "ignore"] : "ignore",
      windowsHide: true,
      detached: false,
    });
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinText, "utf8");
    }
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function openTargetInBrowser(
  target: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === "darwin") {
    return spawnDetached("open", [target]);
  }
  if (platform === "win32") {
    return spawnDetached("cmd.exe", ["/c", "start", "", target]);
  }
  return spawnDetached("xdg-open", [target]);
}

export function copyTextToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!text) return false;
  if (platform === "darwin") {
    return spawnDetached("pbcopy", [], text);
  }
  if (platform === "win32") {
    return spawnDetached("clip.exe", [], text);
  }
  return spawnDetached("wl-copy", [], text) || spawnDetached("xclip", ["-selection", "clipboard"], text);
}

function writePrivateGuideFile(stateDir: string, fileName: string, html: string): string {
  const runDir = path.join(stateDir, "run");
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  hardenPermissions(runDir, true);
  const filePath = path.join(runDir, fileName);
  fs.writeFileSync(filePath, html, { encoding: "utf8", mode: 0o600 });
  hardenPermissions(filePath, false);
  return filePath;
}

export function clearPairingGuideFile(stateDir: string): void {
  const filePath = path.join(stateDir, "run", "magpie-pair-guide.html");
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup error
  }
}

export function classifyTailscaleIssue(params: {
  binaryPath: string | null;
  nodeRunning?: boolean;
  hasNode?: boolean;
  magicDnsEnabled?: boolean;
  dnsName?: string | null;
  funnelCapable?: boolean;
  conflictTarget?: string | null;
  approvalUrl?: string;
  diagnostics: string[];
}): TailscaleIssueKind {
  if (params.approvalUrl) return "approval_required";
  if (params.conflictTarget) return "port_conflict";
  const joined = params.diagnostics.join(" ").toLowerCase();
  if (!params.hasNode) {
    if (joined.includes("enoent") || joined.includes("not found") || !params.binaryPath) {
      return "not_installed";
    }
    return "not_signed_in";
  }
  if (!params.nodeRunning) return "not_signed_in";
  if (!params.dnsName || params.magicDnsEnabled === false) return "dns_or_https_disabled";
  if (params.funnelCapable === false) return "funnel_acl_missing";
  return "other";
}

export function renderPairingGuideHtml(payload: PairingGuidePayload): string {
  const safeUrl = escapeHtml(payload.mcpUrl);
  const safeCode = escapeHtml(payload.passcode);
  const ttlSec = Math.max(30, Math.round(payload.expiresInSec));
  const revokedBanner = payload.revokedPrevious
    ? `<div class="banner banner-warn">已取消全部旧 OAuth 认证（吊销 ${payload.revokedTokens ?? 0} 个令牌 / ${payload.revokedClients ?? 0} 个客户端），原有远程 MCP 会话已断开，请使用下方新配对码重新连接。</div>`
    : "";
  const clipNote = payload.copiedToClipboard
    ? `<span class="pill pill-ok">MCP URL 已自动复制到剪贴板</span>`
    : "";

  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gemini Use · OAuth 配对与 MCP 配置</title>
  <style>
    :root { color-scheme: light dark; --bg:#ffffff; --fg:#111827; --card:#f8fafc; --border:#e2e8f0; --muted:#64748b; --accent:#2563eb; --warn-bg:#fffbeb; --warn-border:#f59e0b; }
    @media (prefers-color-scheme: dark) {
      :root { --bg:#0f172a; --fg:#f1f5f9; --card:#1e293b; --border:#334155; --muted:#94a3b8; --accent:#3b82f6; --warn-bg:#422006; --warn-border:#d97706; }
    }
    * { box-sizing:border-box; }
    body { margin:0; padding:28px 18px; background:var(--bg); color:var(--fg); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; line-height:1.6; }
    .wrap { max-width:680px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px 22px; }
    h1 { margin:0 0 6px; font-size:20px; }
    h2 { margin:0 0 10px; font-size:15px; }
    .muted { color:var(--muted); font-size:13.5px; margin:0; }
    .pill { display:inline-block; font-size:12px; padding:2px 10px; border-radius:999px; border:1px solid var(--border); color:var(--muted); margin-top:8px; }
    .pill-ok { border-color:var(--accent); color:var(--accent); }
    .banner { padding:12px 14px; border-radius:10px; font-size:13.5px; border:1px solid var(--warn-border); background:var(--warn-bg); }
    .field { margin-top:14px; }
    .label { font-size:12.5px; color:var(--muted); margin-bottom:6px; display:flex; justify-content:space-between; }
    .copy-row { display:flex; gap:10px; align-items:center; background:var(--bg); border:1px solid var(--border); border-radius:10px; padding:10px 12px; }
    .val { flex:1; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:14px; word-break:break-all; }
    .val-code { font-size:22px; font-weight:700; letter-spacing:2px; }
    button { border:0; background:var(--accent); color:#fff; border-radius:8px; padding:8px 14px; font-size:13px; font-weight:600; cursor:pointer; white-space:nowrap; }
    button:hover { opacity:.92; }
    ol { margin:8px 0 0; padding-left:20px; font-size:14px; display:flex; flex-direction:column; gap:6px; }
  </style>
</head>
<body>
  <main class="wrap">
    <section class="card">
      <h1>Gemini Use · OAuth 一次性配对</h1>
      <p class="muted">配对窗口仅对当前 1 次授权有效，完成后自动关闭。</p>
      ${clipNote}
    </section>
    ${revokedBanner}
    <section class="card">
      <div class="field" style="margin-top:0">
        <div class="label"><span>第 1 步：MCP 接入地址（粘贴到 Gemini Desktop）</span></div>
        <div class="copy-row">
          <span class="val" id="mcp-url">${safeUrl}</span>
          <button type="button" data-copy="mcp-url">复制 MCP URL</button>
        </div>
      </div>
      <div class="field">
        <div class="label"><span>第 2 步：8 位一次性配对码（浏览器授权页输入）</span><span id="countdown"></span></div>
        <div class="copy-row">
          <span class="val val-code" id="passcode">${safeCode}</span>
          <button type="button" data-copy="passcode">复制配对码</button>
        </div>
      </div>
    </section>
    <section class="card">
      <h2>如何完成 Gemini Desktop / 远程 MCP 客户端配置</h2>
      <ol>
        <li>打开 <strong>Gemini Desktop</strong> → <strong>Customize</strong> → <strong>Connected Apps（关联的应用）</strong>。</li>
        <li>若之前已添加过相同 URL 的旧连接：<strong>请先移除旧条目</strong>（避免重新关联同一 URL 触发 1162 报错），再点击 <strong>+ Custom</strong> 并粘贴上方的 <strong>MCP URL</strong>。</li>
        <li>在倒计时结束前点击「关联」，并在弹出的 OAuth 浏览器授权页中输入上方 <strong>8 位一次性配对码</strong> 批准即可。</li>
      </ol>
    </section>
  </main>
  <script>
    document.querySelectorAll("button[data-copy]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-copy");
        const text = document.getElementById(id)?.textContent || "";
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = "已复制";
          setTimeout(() => { btn.textContent = orig; }, 1400);
        } catch {}
      });
    });
    let left = ${ttlSec};
    const cd = document.getElementById("countdown");
    function tick() {
      if (left <= 0) { cd.textContent = "已过期，请在 Magpie 重新点击配对"; return; }
      const m = Math.floor(left / 60);
      const s = String(left % 60).padStart(2, "0");
      cd.textContent = "剩余 " + m + ":" + s;
      left -= 1;
      setTimeout(tick, 1000);
    }
    tick();
  </script>
</body>
</html>`;
}

export function renderTailscaleSetupGuideHtml(payload: TailscaleSetupGuidePayload): string {
  const titles: Record<TailscaleIssueKind, string> = {
    not_installed: "未检测到 Tailscale：请先安装并登录",
    not_signed_in: "Tailscale 未登录或未启动",
    dns_or_https_disabled: "请在 Tailscale 控制台开启 MagicDNS 与 HTTPS",
    funnel_acl_missing: "Tailnet ACL 缺少 Funnel 权限",
    approval_required: "需要完成一次性 Tailscale Funnel 浏览器审批",
    port_conflict: "Tailscale Funnel 端口已被占用",
    other: "Tailscale 尚未就绪",
  };

  const diagList =
    payload.diagnostics.length > 0
      ? payload.diagnostics.map((d) => `<li>${escapeHtml(d)}</li>`).join("")
      : `<li>${escapeHtml(payload.summary)}</li>`;

  const approvalBlock = payload.approvalUrl
    ? `<section class="card card-accent">
        <h2>立即完成 Tailscale Funnel 授权</h2>
        <p class="muted">Tailscale 要求首次为该节点开启 Funnel 时在浏览器点一次确认：</p>
        <p style="margin:12px 0 0"><a class="btn-link" href="${escapeHtml(payload.approvalUrl)}" target="_blank" rel="noopener">打开 Tailscale Funnel 审批页</a></p>
      </section>`
    : "";

  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gemini Use · Tailscale 安装与配置向导</title>
  <style>
    :root { color-scheme: light dark; --bg:#ffffff; --fg:#111827; --card:#f8fafc; --border:#e2e8f0; --muted:#64748b; --accent:#2563eb; --warn-bg:#fffbeb; --warn-border:#f59e0b; }
    @media (prefers-color-scheme: dark) {
      :root { --bg:#0f172a; --fg:#f1f5f9; --card:#1e293b; --border:#334155; --muted:#94a3b8; --accent:#3b82f6; --warn-bg:#422006; --warn-border:#d97706; }
    }
    * { box-sizing:border-box; }
    body { margin:0; padding:28px 18px; background:var(--bg); color:var(--fg); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; line-height:1.6; }
    .wrap { max-width:720px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px 22px; }
    .card-warn { background:var(--warn-bg); border-color:var(--warn-border); }
    .card-accent { border-color:var(--accent); }
    h1 { margin:0 0 6px; font-size:20px; }
    h2 { margin:0 0 10px; font-size:15px; }
    .muted { color:var(--muted); font-size:13.5px; margin:0; }
    .cmd-row { display:flex; gap:10px; align-items:center; background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:9px 12px; margin-top:8px; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; flex:1; word-break:break-all; }
    button, .btn-link { display:inline-block; border:0; background:var(--accent); color:#fff; border-radius:8px; padding:7px 13px; font-size:13px; font-weight:600; cursor:pointer; text-decoration:none; white-space:nowrap; }
    .links { display:flex; flex-wrap:wrap; gap:10px; margin-top:10px; }
    ul, ol { margin:8px 0 0; padding-left:20px; font-size:13.5px; display:flex; flex-direction:column; gap:6px; }
  </style>
</head>
<body>
  <main class="wrap">
    <section class="card card-warn">
      <h1>${escapeHtml(titles[payload.issue])}</h1>
      <p class="muted">Gemini Use Magpie 插件仅启用 Tailscale Funnel + OAuth 2.0 安全远程模式。</p>
      <ul>${diagList}</ul>
    </section>
    ${approvalBlock}
    <section class="card">
      <h2>第 1 步：安装并登录 Tailscale</h2>
      <p class="muted">如尚未安装 Tailscale，可点击下方官方下载页或复制对应系统命令安装：</p>
      <div class="links">
        <a class="btn-link" href="https://tailscale.com/download" target="_blank" rel="noopener">打开 Tailscale 官方下载页</a>
      </div>
      <div class="cmd-row"><code id="cmd-mac">brew install --cask tailscale</code><button type="button" data-copy="cmd-mac">复制 (macOS)</button></div>
      <div class="cmd-row"><code id="cmd-win">winget install Tailscale.Tailscale</code><button type="button" data-copy="cmd-win">复制 (Windows)</button></div>
      <div class="cmd-row"><code id="cmd-linux">curl -fsSL https://tailscale.com/install.sh | sh &amp;&amp; sudo tailscale up</code><button type="button" data-copy="cmd-linux">复制 (Linux)</button></div>
    </section>
    <section class="card">
      <h2>第 2 步：开启 MagicDNS、HTTPS 与 Funnel 权限</h2>
      <ol>
        <li>打开 Tailscale 管理控制台的 DNS 页面，开启 <strong>MagicDNS</strong> 与 <strong>Enable HTTPS</strong>。</li>
        <li>确认 Tailnet Access Controls（ACL）的 <code>nodeAttrs</code> 包含 <code>"attr": ["funnel"]</code>。</li>
        <li>全部就绪后，回到 Magpie 的 <strong>Gemini Use</strong> 插件页重新开启开关或点击配对按钮即可自动完成接入。</li>
      </ol>
      <div class="links">
        <a class="btn-link" href="https://login.tailscale.com/admin/dns" target="_blank" rel="noopener">打开 Tailscale DNS 设置</a>
        <a class="btn-link" href="https://login.tailscale.com/admin/acls" target="_blank" rel="noopener">打开 Tailscale ACL 设置</a>
      </div>
    </section>
  </main>
  <script>
    document.querySelectorAll("button[data-copy]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-copy");
        const text = document.getElementById(id)?.textContent || "";
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = "已复制";
          setTimeout(() => { btn.textContent = orig; }, 1400);
        } catch {}
      });
    });
  </script>
</body>
</html>`;
}

export function openPairingGuideInBrowser(
  stateDir: string,
  payload: PairingGuidePayload,
  deps: BrowserGuideDeps = {}
): { filePath: string; copiedToClipboard: boolean; openedBrowser: boolean } {
  const platform = deps.platform ?? process.platform;
  const copyFn = deps.copyClipboard ?? ((text) => copyTextToClipboard(text, platform));
  const openFn = deps.openTarget ?? ((target) => openTargetInBrowser(target, platform));

  const copiedToClipboard = copyFn(payload.mcpUrl);
  const html = renderPairingGuideHtml({ ...payload, copiedToClipboard });
  const filePath = writePrivateGuideFile(stateDir, "magpie-pair-guide.html", html);
  const openedBrowser = openFn(filePath) !== false;
  return { filePath, copiedToClipboard, openedBrowser };
}

export function openTailscaleSetupGuideInBrowser(
  stateDir: string,
  payload: TailscaleSetupGuidePayload,
  deps: BrowserGuideDeps = {}
): { filePath: string; openedBrowser: boolean } {
  const platform = deps.platform ?? process.platform;
  const openFn = deps.openTarget ?? ((target) => openTargetInBrowser(target, platform));

  const html = renderTailscaleSetupGuideHtml(payload);
  const filePath = writePrivateGuideFile(stateDir, "magpie-tailscale-setup.html", html);
  const openedBrowser = openFn(filePath) !== false;
  return { filePath, openedBrowser };
}
