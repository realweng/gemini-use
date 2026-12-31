import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  deleteMcpServerFromConfigFile,
  readMcpServersForEditor,
  setMcpServerEnabledInConfigFile,
  upsertMcpServerInConfigFile,
  validateMcpServerId,
  type SecretMapPatch,
  type UpsertMcpServerInput,
} from "../config/mcp-servers-store.js";
import { AppError } from "../errors.js";
import type { RedactedDownstreamServerSummary } from "../mcp-proxy/hub.js";
import { callAdminIpc } from "../transport/admin-ipc.js";
import { safeEqual } from "../transport/oauth-crypto.js";
import { openTargetInBrowser, type BrowserGuideDeps } from "./browser-guide.js";

const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const MAX_EDITOR_BODY_BYTES = 128 * 1024;

export interface McpMutationResult {
  ok: boolean;
  reloadedDaemon: boolean;
  warning?: string;
  servers?: RedactedDownstreamServerSummary[];
}

export interface McpEditorServerOptions {
  configPath: string;
  stateDir: string;
  readOnlyMode: boolean;
  idleTtlMs?: number;
  getLiveServers?: () => Promise<RedactedDownstreamServerSummary[]>;
  onAfterMutate?: (info: {
    kind: "upsert" | "toggle" | "delete" | "reconnect";
    serverId?: string;
  }) => Promise<McpMutationResult>;
  verifyConfigPathConsistency?: () => Promise<{ ok: boolean; daemonConfigPath?: string; message?: string }>;
}

export interface McpEditorServerHandle {
  url: string;
  port: number;
  token: string;
  getEditorUrl: (editServerId?: string) => string;
  updateRuntimeFlags: (flags: { configPath?: string; readOnlyMode?: boolean }) => void;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self';",
  });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_EDITOR_BODY_BYTES) {
      throw new AppError("INVALID_INPUT", "Request body too large.");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AppError("INVALID_INPUT", "Expected JSON object body.");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("INVALID_INPUT", "Invalid JSON request body.");
  }
}

function isLoopbackRemote(addr?: string): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isAllowedEditorHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

function parseSecretPatch(raw: unknown): SecretMapPatch | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const set: Record<string, string> = {};
  const remove: string[] = [];
  if (obj.set && typeof obj.set === "object" && !Array.isArray(obj.set)) {
    for (const [k, v] of Object.entries(obj.set as Record<string, unknown>)) {
      if (typeof v === "string") set[k] = v;
    }
  }
  if (Array.isArray(obj.remove)) {
    for (const item of obj.remove) {
      if (typeof item === "string" && item.trim()) remove.push(item.trim());
    }
  }
  if (Object.keys(set).length === 0 && remove.length === 0) return undefined;
  return {
    ...(Object.keys(set).length > 0 ? { set } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  };
}

function parseStringList(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string");
}

export async function defaultVerifyDaemonConfigPath(
  stateDir: string,
  expectedConfigPath: string
): Promise<{ ok: boolean; daemonConfigPath?: string; message?: string }> {
  try {
    const status = await callAdminIpc<{ configPath?: string }>(stateDir, "GET", "/status", undefined, {
      timeoutMs: 2_500,
    });
    if (typeof status.configPath === "string" && status.configPath.trim()) {
      const normalizedDaemon = path.resolve(status.configPath);
      const normalizedExpected = path.resolve(expectedConfigPath);
      if (normalizedDaemon !== normalizedExpected) {
        return {
          ok: false,
          daemonConfigPath: normalizedDaemon,
          message: `运行中的守护进程加载的是 "${normalizedDaemon}"，与当前配置文件 "${normalizedExpected}" 不一致，已中止写入以防修改未生效。`,
        };
      }
    }
    return { ok: true, daemonConfigPath: status.configPath };
  } catch {
    // Daemon offline or older daemon without admin.sock; allow writing config.yaml cleanly
    return { ok: true };
  }
}

export function renderMcpEditorHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gemini Use · 第三方 MCP 纳管配置</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --fg: #111827;
      --card: #f8fafc;
      --border: #e2e8f0;
      --muted: #64748b;
      --accent: #2563eb;
      --ok: #16a34a;
      --warn: #d97706;
      --err: #dc2626;
      --input-bg: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a;
        --fg: #f1f5f9;
        --card: #1e293b;
        --border: #334155;
        --muted: #94a3b8;
        --accent: #3b82f6;
        --ok: #22c55e;
        --warn: #f59e0b;
        --err: #ef4444;
        --input-bg: #0b1220;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 18px 48px;
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .wrap { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; }
    .head-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    h1 { margin: 0 0 4px; font-size: 20px; }
    h2 { margin: 0; font-size: 16px; }
    .muted { color: var(--muted); font-size: 13px; margin: 0; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    .banner { padding: 10px 14px; border-radius: 10px; font-size: 13px; border: 1px solid var(--border); }
    .banner-ok { border-color: var(--ok); color: var(--ok); }
    .banner-err { border-color: var(--err); color: var(--err); }
    .banner-warn { border-color: var(--warn); color: var(--warn); }
    .hidden { display: none !important; }
    .btn-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    button {
      border: 1px solid var(--border);
      background: var(--input-bg);
      color: var(--fg);
      border-radius: 8px;
      padding: 7px 13px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover:not(:disabled) { opacity: 0.9; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn-danger { color: var(--err); border-color: var(--err); }
    .btn-sm { padding: 4px 10px; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11.5px;
      border: 1px solid var(--border);
      margin-right: 4px;
      margin-top: 2px;
    }
    .pill-ok { border-color: var(--ok); color: var(--ok); }
    .pill-err { border-color: var(--err); color: var(--err); }
    .pill-muted { color: var(--muted); }
    .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 14px; }
    @media (max-width: 680px) { .form-grid { grid-template-columns: 1fr; } }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field-full { grid-column: 1 / -1; }
    label { font-size: 12.5px; font-weight: 600; color: var(--muted); }
    input[type="text"], input[type="number"], input[type="password"], select, textarea {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      color: var(--fg);
      font-size: 13px;
      font-family: inherit;
    }
    textarea { min-height: 68px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .kv-list { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; }
    .kv-row { display: grid; grid-template-columns: 1fr 1.4fr auto; gap: 8px; align-items: center; }
    .check-row { display: flex; align-items: center; gap: 8px; margin-top: 4px; font-size: 13px; font-weight: 500; color: var(--fg); }
    .err-detail { color: var(--err); font-size: 12px; margin-top: 3px; word-break: break-word; }
  </style>
</head>
<body>
  <main class="wrap">
    <section class="card">
      <div class="head-row">
        <div>
          <h1>Gemini Use · 第三方 MCP 纳管配置</h1>
          <p class="muted">本页面仅在 127.0.0.1 临时运行，所有密钥直接写入本机 <span class="mono" id="cfg-path">config.yaml</span>（0600 权限），不经过 Magpie 选项存储。</p>
        </div>
        <div class="btn-row">
          <button type="button" id="btn-reload-all">全部重连</button>
          <button type="button" class="btn-primary" id="btn-new">+ 新增 MCP</button>
        </div>
      </div>
      <div id="readonly-banner" class="banner banner-warn hidden" style="margin-top:12px">
        当前处于只读保护模式（readOnlyMode）：禁止新增、修改、删除或启停 MCP 配置，仅可查看状态或重连已配置服务。
      </div>
      <div id="feedback" class="banner hidden" style="margin-top:12px"></div>
    </section>

    <section class="card">
      <div class="head-row">
        <h2>已纳管的第三方 MCP</h2>
        <span class="muted" id="server-count"></span>
      </div>
      <table>
        <thead>
          <tr>
            <th>服务 ID</th>
            <th>类型与目标</th>
            <th>运行状态</th>
            <th>超时 / 密钥键</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="server-tbody">
          <tr><td colspan="5" class="muted">加载中…</td></tr>
        </tbody>
      </table>
    </section>

    <section class="card" id="editor-card">
      <div class="head-row">
        <h2 id="form-title">新增第三方 MCP</h2>
        <button type="button" class="btn-sm" id="btn-reset">清空 / 取消编辑</button>
      </div>
      <form id="mcp-form">
        <div class="form-grid">
          <div class="field">
            <label for="f-id">服务 ID（字母/数字开头，支持 . _ -）</label>
            <input type="text" id="f-id" placeholder="例如 stitch / github / context7" required>
          </div>
          <div class="field">
            <label for="f-transport">传输方式</label>
            <select id="f-transport">
              <option value="http">HTTP (Streamable HTTP)</option>
              <option value="stdio">stdio (本地命令行)</option>
            </select>
          </div>

          <div class="field field-full" id="wrap-url">
            <label for="f-url">MCP URL（http:// 或 https://，支持 \${ENV_VAR}）</label>
            <input type="text" id="f-url" placeholder="https://example.com/mcp">
          </div>

          <div class="field" id="wrap-command">
            <label for="f-command">启动命令（command）</label>
            <input type="text" id="f-command" placeholder="例如 npx / uvx / node">
          </div>
          <div class="field" id="wrap-args">
            <label for="f-args">命令参数（每行一个参数）</label>
            <textarea id="f-args" placeholder="-y&#10;@modelcontextprotocol/server-filesystem&#10;/path/to/dir"></textarea>
          </div>

          <div class="field field-full" id="wrap-headers">
            <div class="head-row">
              <label>HTTP Headers（编辑时留空将保留已保存的密钥）</label>
              <button type="button" class="btn-sm" id="btn-add-header">+ 添加 Header</button>
            </div>
            <div class="kv-list" id="headers-list"></div>
          </div>

          <div class="field field-full hidden" id="wrap-env">
            <div class="head-row">
              <label>环境变量 Env（编辑时留空将保留已保存的密钥）</label>
              <button type="button" class="btn-sm" id="btn-add-env">+ 添加环境变量</button>
            </div>
            <div class="kv-list" id="env-list"></div>
          </div>

          <div class="field">
            <label for="f-timeout">单次调用超时（timeoutMs，毫秒）</label>
            <input type="number" id="f-timeout" min="1000" step="1000" value="120000">
          </div>
          <div class="field">
            <label>启用状态</label>
            <label class="check-row"><input type="checkbox" id="f-enabled" checked> 保存后立即启用并热连接</label>
          </div>

          <div class="field">
            <label for="f-allow">工具白名单 allowTools（可选，逗号或换行分隔通配符）</label>
            <textarea id="f-allow" placeholder="留空表示全部允许，如 list_*, get_*"></textarea>
          </div>
          <div class="field">
            <label for="f-deny">工具黑名单 denyTools（可选，逗号或换行分隔通配符）</label>
            <textarea id="f-deny" placeholder="例如 *_delete, drop_*"></textarea>
          </div>
        </div>

        <div class="btn-row" style="margin-top:16px">
          <button type="submit" class="btn-primary" id="btn-save">保存并热重载</button>
        </div>
      </form>
    </section>
  </main>

  <script>
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const TOKEN = hashParams.get("token") || "";
    const INITIAL_EDIT_ID = hashParams.get("edit") || "";

    let state = {
      readOnlyMode: false,
      servers: [],
      editingId: null,
      removedHeaderKeys: new Set(),
      removedEnvKeys: new Set(),
    };

    function showFeedback(kind, msg) {
      const el = document.getElementById("feedback");
      el.className = "banner " + (kind === "ok" ? "banner-ok" : kind === "warn" ? "banner-warn" : "banner-err");
      el.textContent = msg;
      el.classList.remove("hidden");
    }

    async function api(method, url, body) {
      const res = await fetch(url, {
        method,
        headers: {
          "X-Gemini-Editor-Token": TOKEN,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || data.message || ("HTTP " + res.status));
      }
      return data;
    }

    function updateTransportVisibility() {
      const t = document.getElementById("f-transport").value;
      const isHttp = t === "http";
      document.getElementById("wrap-url").classList.toggle("hidden", !isHttp);
      document.getElementById("wrap-headers").classList.toggle("hidden", !isHttp);
      document.getElementById("wrap-command").classList.toggle("hidden", isHttp);
      document.getElementById("wrap-args").classList.toggle("hidden", isHttp);
      document.getElementById("wrap-env").classList.toggle("hidden", isHttp);
    }

    function addKvRow(listId, key = "", existingSecret = false) {
      const list = document.getElementById(listId);
      const row = document.createElement("div");
      row.className = "kv-row";
      row.dataset.existingKey = existingSecret ? key : "";

      const kInput = document.createElement("input");
      kInput.type = "text";
      kInput.placeholder = listId === "headers-list" ? "Header 名（如 X-Goog-Api-Key）" : "变量名（如 GITHUB_TOKEN）";
      kInput.value = key;
      if (existingSecret) kInput.readOnly = true;

      const vInput = document.createElement("input");
      vInput.type = "password";
      vInput.autocomplete = "off";
      vInput.placeholder = existingSecret ? "已配置（留空保持不变，输入新值则覆盖）" : "值（支持 \${ENV_VAR}）";

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn-sm btn-danger";
      rmBtn.textContent = "移除";
      rmBtn.addEventListener("click", () => {
        if (existingSecret && key) {
          if (listId === "headers-list") state.removedHeaderKeys.add(key);
          else state.removedEnvKeys.add(key);
        }
        row.remove();
      });

      row.append(kInput, vInput, rmBtn);
      list.appendChild(row);
    }

    function collectSecretPatch(listId, removedSet) {
      const set = {};
      const rows = document.getElementById(listId).querySelectorAll(".kv-row");
      rows.forEach((row) => {
        const inputs = row.querySelectorAll("input");
        const k = inputs[0].value.trim();
        const v = inputs[1].value;
        const isExisting = Boolean(row.dataset.existingKey);
        if (!k) return;
        if (isExisting && v === "") return;
        set[k] = v;
      });
      const remove = Array.from(removedSet);
      if (Object.keys(set).length === 0 && remove.length === 0) return undefined;
      return { set, remove };
    }

    function splitGlobList(raw) {
      return raw
        .split(/[\\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    function resetForm() {
      state.editingId = null;
      state.removedHeaderKeys = new Set();
      state.removedEnvKeys = new Set();
      document.getElementById("form-title").textContent = "新增第三方 MCP";
      const idEl = document.getElementById("f-id");
      idEl.value = "";
      idEl.readOnly = false;
      document.getElementById("f-transport").value = "http";
      document.getElementById("f-url").value = "";
      document.getElementById("f-command").value = "";
      document.getElementById("f-args").value = "";
      document.getElementById("f-timeout").value = "120000";
      document.getElementById("f-enabled").checked = true;
      document.getElementById("f-allow").value = "";
      document.getElementById("f-deny").value = "";
      document.getElementById("headers-list").replaceChildren();
      document.getElementById("env-list").replaceChildren();
      updateTransportVisibility();
    }

    function startEdit(srv) {
      resetForm();
      state.editingId = srv.id;
      document.getElementById("form-title").textContent = "编辑 MCP：" + srv.id;
      const idEl = document.getElementById("f-id");
      idEl.value = srv.id;
      idEl.readOnly = true;
      document.getElementById("f-transport").value = srv.transport;
      document.getElementById("f-url").value = srv.url || "";
      document.getElementById("f-command").value = srv.command || "";
      document.getElementById("f-args").value = (srv.args || []).join("\\n");
      document.getElementById("f-timeout").value = String(srv.timeoutMs || 120000);
      document.getElementById("f-enabled").checked = Boolean(srv.enabled);
      document.getElementById("f-allow").value = (srv.allowTools || []).join("\\n");
      document.getElementById("f-deny").value = (srv.denyTools || []).join("\\n");
      (srv.headerKeys || []).forEach((k) => addKvRow("headers-list", k, true));
      (srv.envKeys || []).forEach((k) => addKvRow("env-list", k, true));
      updateTransportVisibility();
      document.getElementById("editor-card").scrollIntoView({ behavior: "smooth" });
    }

    function renderTable() {
      const tbody = document.getElementById("server-tbody");
      document.getElementById("server-count").textContent = "共 " + state.servers.length + " 个服务";
      if (state.servers.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.className = "muted";
        td.textContent = "暂未配置第三方 MCP，可在下方表单新增。";
        tr.appendChild(td);
        tbody.replaceChildren(tr);
        return;
      }

      const rows = state.servers.map((srv) => {
        const tr = document.createElement("tr");

        const tdId = document.createElement("td");
        tdId.className = "mono";
        tdId.textContent = srv.id;

        const tdTarget = document.createElement("td");
        const tPill = document.createElement("span");
        tPill.className = "pill";
        tPill.textContent = srv.transport.toUpperCase();
        tdTarget.appendChild(tPill);
        const targetSpan = document.createElement("span");
        targetSpan.className = "mono";
        targetSpan.textContent = srv.transport === "http" ? (srv.url || "") : ([srv.command || "", ...(srv.args || [])].join(" ").trim());
        tdTarget.appendChild(targetSpan);

        const tdStatus = document.createElement("td");
        const stPill = document.createElement("span");
        if (!srv.enabled) {
          stPill.className = "pill pill-muted";
          stPill.textContent = "已禁用";
        } else if (srv.live?.connected) {
          stPill.className = "pill pill-ok";
          stPill.textContent = "已连接 · " + (srv.live.toolCount || 0) + " 工具";
        } else if (srv.live?.error) {
          stPill.className = "pill pill-err";
          stPill.textContent = "连接失败";
        } else {
          stPill.className = "pill pill-muted";
          stPill.textContent = "未连接 / 守护未运行";
        }
        tdStatus.appendChild(stPill);
        if (srv.live?.error) {
          const errDiv = document.createElement("div");
          errDiv.className = "err-detail";
          errDiv.textContent = srv.live.error;
          tdStatus.appendChild(errDiv);
        }

        const tdMeta = document.createElement("td");
        const toDiv = document.createElement("div");
        toDiv.className = "muted";
        toDiv.textContent = Math.round((srv.timeoutMs || 120000) / 1000) + "s";
        tdMeta.appendChild(toDiv);
        const keys = srv.transport === "http" ? (srv.headerKeys || []) : (srv.envKeys || []);
        keys.forEach((k) => {
          const kp = document.createElement("span");
          kp.className = "pill pill-muted mono";
          kp.textContent = k;
          tdMeta.appendChild(kp);
        });

        const tdAct = document.createElement("td");
        const actRow = document.createElement("div");
        actRow.className = "btn-row";

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "btn-sm";
        editBtn.textContent = "编辑";
        editBtn.disabled = state.readOnlyMode;
        editBtn.addEventListener("click", () => startEdit(srv));

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "btn-sm";
        toggleBtn.textContent = srv.enabled ? "禁用" : "启用";
        toggleBtn.disabled = state.readOnlyMode;
        toggleBtn.addEventListener("click", async () => {
          try {
            const res = await api("POST", "/api/servers/" + encodeURIComponent(srv.id) + "/toggle", { enabled: !srv.enabled });
            showFeedback(res.warning ? "warn" : "ok", res.warning || ("已" + (!srv.enabled ? "启用" : "禁用") + " " + srv.id + " 并热重载"));
            await loadServers();
          } catch (e) {
            showFeedback("err", e.message);
          }
        });

        const reconBtn = document.createElement("button");
        reconBtn.type = "button";
        reconBtn.className = "btn-sm";
        reconBtn.textContent = "重连";
        reconBtn.addEventListener("click", async () => {
          try {
            const res = await api("POST", "/api/servers/reconnect", { serverId: srv.id });
            showFeedback(res.warning ? "warn" : "ok", res.warning || ("已重新连接 " + srv.id));
            await loadServers();
          } catch (e) {
            showFeedback("err", e.message);
          }
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn-sm btn-danger";
        delBtn.textContent = "删除";
        delBtn.disabled = state.readOnlyMode;
        delBtn.addEventListener("click", async () => {
          if (!confirm("确定从 config.yaml 中移除第三方 MCP「" + srv.id + "」吗？")) return;
          try {
            const res = await api("DELETE", "/api/servers/" + encodeURIComponent(srv.id));
            if (state.editingId === srv.id) resetForm();
            showFeedback(res.warning ? "warn" : "ok", res.warning || ("已删除 " + srv.id + " 并热重载"));
            await loadServers();
          } catch (e) {
            showFeedback("err", e.message);
          }
        });

        actRow.append(editBtn, toggleBtn, reconBtn, delBtn);
        tdAct.appendChild(actRow);
        tr.append(tdId, tdTarget, tdStatus, tdMeta, tdAct);
        return tr;
      });
      tbody.replaceChildren(...rows);
    }

    async function loadServers(applyInitialEdit = false) {
      const data = await api("GET", "/api/servers");
      state.readOnlyMode = Boolean(data.readOnlyMode);
      state.servers = Array.isArray(data.servers) ? data.servers : [];
      document.getElementById("cfg-path").textContent = data.configPath || "config.yaml";
      document.getElementById("readonly-banner").classList.toggle("hidden", !state.readOnlyMode);
      document.getElementById("btn-new").disabled = state.readOnlyMode;
      document.getElementById("btn-save").disabled = state.readOnlyMode;
      renderTable();
      if (applyInitialEdit && INITIAL_EDIT_ID) {
        const target = state.servers.find((s) => s.id === INITIAL_EDIT_ID);
        if (target) startEdit(target);
      }
    }

    document.getElementById("f-transport").addEventListener("change", updateTransportVisibility);
    document.getElementById("btn-add-header").addEventListener("click", () => addKvRow("headers-list", "", false));
    document.getElementById("btn-add-env").addEventListener("click", () => addKvRow("env-list", "", false));
    document.getElementById("btn-reset").addEventListener("click", resetForm);
    document.getElementById("btn-new").addEventListener("click", () => {
      resetForm();
      document.getElementById("editor-card").scrollIntoView({ behavior: "smooth" });
    });
    document.getElementById("btn-reload-all").addEventListener("click", async () => {
      try {
        const res = await api("POST", "/api/servers/reconnect", {});
        showFeedback(res.warning ? "warn" : "ok", res.warning || "已触发全部下游 MCP 热重载");
        await loadServers();
      } catch (e) {
        showFeedback("err", e.message);
      }
    });

    document.getElementById("mcp-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.readOnlyMode) return;
      const transport = document.getElementById("f-transport").value;
      const payload = {
        id: document.getElementById("f-id").value.trim(),
        transport,
        enabled: document.getElementById("f-enabled").checked,
        timeoutMs: Number(document.getElementById("f-timeout").value) || 120000,
        allowTools: splitGlobList(document.getElementById("f-allow").value),
        denyTools: splitGlobList(document.getElementById("f-deny").value),
      };
      if (transport === "http") {
        payload.url = document.getElementById("f-url").value.trim();
        payload.headersPatch = collectSecretPatch("headers-list", state.removedHeaderKeys);
      } else {
        payload.command = document.getElementById("f-command").value.trim();
        payload.args = document.getElementById("f-args").value.split("\\n").map((s) => s.trim()).filter(Boolean);
        payload.envPatch = collectSecretPatch("env-list", state.removedEnvKeys);
      }
      const saveBtn = document.getElementById("btn-save");
      saveBtn.disabled = true;
      try {
        const res = await api("POST", "/api/servers", payload);
        showFeedback(res.warning ? "warn" : "ok", res.warning || ("已保存 " + payload.id + " 并完成热重载"));
        resetForm();
        await loadServers();
      } catch (err) {
        showFeedback("err", err.message);
      } finally {
        saveBtn.disabled = state.readOnlyMode;
      }
    });

    updateTransportVisibility();
    loadServers(true).catch((e) => showFeedback("err", "加载失败：" + e.message));
  </script>
</body>
</html>`;
}

export async function startMcpEditorServer(
  options: McpEditorServerOptions
): Promise<McpEditorServerHandle> {
  const token = crypto.randomBytes(32).toString("hex");
  const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  let currentConfigPath = options.configPath;
  let currentReadOnlyMode = options.readOnlyMode;
  let actualPort = 0;
  let closed = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const verifyConfigPath =
    options.verifyConfigPathConsistency ??
    (() => defaultVerifyDaemonConfigPath(options.stateDir, currentConfigPath));

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTtlMs <= 0 || closed) return;
    idleTimer = setTimeout(() => {
      void close();
    }, idleTtlMs);
    idleTimer.unref?.();
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLoopbackRemote(req.socket.remoteAddress) || !isAllowedEditorHost(req.headers.host, actualPort)) {
        sendJson(res, 403, { ok: false, error: "Forbidden: loopback host only." });
        return;
      }

      const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
      const p = urlObj.pathname;

      if (p === "/" && req.method === "GET") {
        resetIdleTimer();
        sendHtml(res, renderMcpEditorHtml());
        return;
      }

      if (p.startsWith("/api/")) {
        const provided = req.headers["x-gemini-editor-token"];
        const providedStr = Array.isArray(provided) ? provided[0] ?? "" : provided ?? "";
        if (!providedStr || !safeEqual(providedStr, token)) {
          sendJson(res, 401, { ok: false, error: "Invalid or missing editor token." });
          return;
        }
        resetIdleTimer();

        if (p === "/api/servers" && req.method === "GET") {
          const items = readMcpServersForEditor(currentConfigPath);
          const liveList = options.getLiveServers ? await options.getLiveServers().catch(() => []) : [];
          const liveById = new Map(liveList.map((s) => [s.id, s]));
          sendJson(res, 200, {
            ok: true,
            configPath: currentConfigPath,
            readOnlyMode: currentReadOnlyMode,
            servers: items.map((item) => ({
              ...item,
              live: liveById.get(item.id) ?? null,
            })),
          });
          return;
        }

        if (p === "/api/servers/reconnect" && req.method === "POST") {
          const body = await readJsonBody(req);
          const serverId =
            typeof body.serverId === "string" && body.serverId.trim()
              ? validateMcpServerId(body.serverId)
              : undefined;
          const mutRes = options.onAfterMutate
            ? await options.onAfterMutate({ kind: "reconnect", serverId })
            : { ok: true, reloadedDaemon: false };
          sendJson(res, 200, { ...mutRes });
          return;
        }

        if (p === "/api/servers" && req.method === "POST") {
          if (currentReadOnlyMode) {
            sendJson(res, 403, { ok: false, error: "Read-only mode is enabled; cannot modify MCP servers." });
            return;
          }
          const check = await verifyConfigPath();
          if (!check.ok) {
            sendJson(res, 409, { ok: false, error: check.message ?? "Daemon config path mismatch." });
            return;
          }
          const body = await readJsonBody(req);
          const transport = body.transport === "stdio" ? "stdio" : body.transport === "http" ? "http" : null;
          if (!transport) {
            sendJson(res, 400, { ok: false, error: 'transport must be "http" or "stdio".' });
            return;
          }
          const input: UpsertMcpServerInput = {
            id: typeof body.id === "string" ? body.id : "",
            transport,
            enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
            url: typeof body.url === "string" ? body.url : undefined,
            headersPatch: parseSecretPatch(body.headersPatch),
            command: typeof body.command === "string" ? body.command : undefined,
            args: parseStringList(body.args),
            envPatch: parseSecretPatch(body.envPatch),
            allowTools: parseStringList(body.allowTools),
            denyTools: parseStringList(body.denyTools),
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          };
          const saved = upsertMcpServerInConfigFile(currentConfigPath, input);
          const mutRes = options.onAfterMutate
            ? await options.onAfterMutate({ kind: "upsert", serverId: saved.id })
            : { ok: true, reloadedDaemon: false };
          sendJson(res, 200, { ...mutRes, serverId: saved.id });
          return;
        }

        const toggleMatch = /^\/api\/servers\/([^/]+)\/toggle$/.exec(p);
        if (toggleMatch && req.method === "POST") {
          if (currentReadOnlyMode) {
            sendJson(res, 403, { ok: false, error: "Read-only mode is enabled; cannot toggle MCP servers." });
            return;
          }
          const check = await verifyConfigPath();
          if (!check.ok) {
            sendJson(res, 409, { ok: false, error: check.message ?? "Daemon config path mismatch." });
            return;
          }
          const serverId = validateMcpServerId(decodeURIComponent(toggleMatch[1]));
          const body = await readJsonBody(req);
          if (typeof body.enabled !== "boolean") {
            sendJson(res, 400, { ok: false, error: "enabled (boolean) is required." });
            return;
          }
          setMcpServerEnabledInConfigFile(currentConfigPath, serverId, body.enabled);
          const mutRes = options.onAfterMutate
            ? await options.onAfterMutate({ kind: "toggle", serverId })
            : { ok: true, reloadedDaemon: false };
          sendJson(res, 200, { ...mutRes, serverId });
          return;
        }

        const deleteMatch = /^\/api\/servers\/([^/]+)$/.exec(p);
        if (deleteMatch && req.method === "DELETE") {
          if (currentReadOnlyMode) {
            sendJson(res, 403, { ok: false, error: "Read-only mode is enabled; cannot delete MCP servers." });
            return;
          }
          const check = await verifyConfigPath();
          if (!check.ok) {
            sendJson(res, 409, { ok: false, error: check.message ?? "Daemon config path mismatch." });
            return;
          }
          const serverId = validateMcpServerId(decodeURIComponent(deleteMatch[1]));
          const deleted = deleteMcpServerFromConfigFile(currentConfigPath, serverId);
          if (!deleted) {
            sendJson(res, 404, { ok: false, error: `MCP server "${serverId}" not found.` });
            return;
          }
          const mutRes = options.onAfterMutate
            ? await options.onAfterMutate({ kind: "delete", serverId })
            : { ok: true, reloadedDaemon: false };
          sendJson(res, 200, { ...mutRes, serverId });
          return;
        }

        sendJson(res, 404, { ok: false, error: "Unknown editor API route." });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found." });
    } catch (err) {
      if (!res.headersSent) {
        const status =
          err instanceof AppError
            ? err.code === "NOT_FOUND"
              ? 404
              : err.code === "INVALID_INPUT"
                ? 400
                : 500
            : 500;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : 0;

  const close = async () => {
    if (closed) return;
    closed = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  resetIdleTimer();

  const getEditorUrl = (editServerId?: string) => {
    const frag = editServerId
      ? `#token=${token}&edit=${encodeURIComponent(editServerId)}`
      : `#token=${token}`;
    return `http://127.0.0.1:${actualPort}/${frag}`;
  };

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    token,
    getEditorUrl,
    updateRuntimeFlags: (flags) => {
      if (flags.configPath) currentConfigPath = flags.configPath;
      if (typeof flags.readOnlyMode === "boolean") currentReadOnlyMode = flags.readOnlyMode;
    },
    close,
  };
}

let sharedEditorHandle: McpEditorServerHandle | null = null;

export async function openMcpEditorInBrowser(
  options: McpEditorServerOptions & { editServerId?: string; browserDeps?: BrowserGuideDeps }
): Promise<{ url: string; openedBrowser: boolean }> {
  if (!sharedEditorHandle) {
    sharedEditorHandle = await startMcpEditorServer(options);
    const handleRef = sharedEditorHandle;
    const origClose = handleRef.close;
    handleRef.close = async () => {
      if (sharedEditorHandle === handleRef) sharedEditorHandle = null;
      await origClose();
    };
  } else {
    sharedEditorHandle.updateRuntimeFlags({
      configPath: options.configPath,
      readOnlyMode: options.readOnlyMode,
    });
  }

  const targetUrl = sharedEditorHandle.getEditorUrl(options.editServerId);
  const platform = options.browserDeps?.platform ?? process.platform;
  const openFn = options.browserDeps?.openTarget ?? ((u) => openTargetInBrowser(u, platform));
  const openedBrowser = openFn(targetUrl) !== false;
  return { url: targetUrl, openedBrowser };
}

export async function stopSharedMcpEditorServer(): Promise<void> {
  if (sharedEditorHandle) {
    const h = sharedEditorHandle;
    sharedEditorHandle = null;
    await h.close().catch(() => {});
  }
}
