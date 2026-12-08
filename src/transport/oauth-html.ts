export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BASE_CSS = `
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
  .card { max-width: 480px; margin: 40px auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
  p { margin: 0 0 16px; font-size: 14px; line-height: 1.5; color: #cbd5e1; }
  .warn { background: #451a03; border: 1px solid #b45309; color: #fde68a; border-radius: 8px; padding: 12px; font-size: 13px; margin-bottom: 16px; }
  .err { background: #450a0a; border: 1px solid #dc2626; color: #fecaca; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px; }
  .meta { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; margin-bottom: 18px; font-size: 13px; word-break: break-all; }
  .meta div { margin-bottom: 6px; }
  .meta div:last-child { margin-bottom: 0; }
  .label { color: #94a3b8; font-weight: 600; margin-right: 6px; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #f1f5f9; }
  input[type="text"] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 16px; letter-spacing: 2px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin-bottom: 16px; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; }
  .approve { background: #2563eb; color: #ffffff; }
  .deny { background: #334155; color: #e2e8f0; }
`;

export function renderApprovalPage(opts: {
  authRequestId: string;
  csrfToken: string;
  clientName: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  errorMessage?: string;
}): string {
  const errorBlock = opts.errorMessage
    ? `<div class="err">${escapeHtml(opts.errorMessage)}</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize gemini-use MCP</title>
  <style>${BASE_CSS}</style>
</head>
<body>
  <div class="card">
    <h1>Authorize gemini-use</h1>
    <p>An MCP client is requesting access to your local development runtime.</p>
    <div class="warn">
      <strong>High-privilege local access:</strong> Approving grants file editing, shell execution, Git operations, and local agent orchestration within your configured workspace roots.
    </div>
    ${errorBlock}
    <div class="meta">
      <div><span class="label">Client:</span>${escapeHtml(opts.clientName)} (${escapeHtml(opts.clientId)})</div>
      <div><span class="label">Scope:</span>${escapeHtml(opts.scope)}</div>
      <div><span class="label">Redirect URI:</span>${escapeHtml(opts.redirectUri)}</div>
    </div>
    <form method="POST" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="auth_request_id" value="${escapeHtml(opts.authRequestId)}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}" />
      <label for="passcode">One-time Passcode (from your local terminal)</label>
      <input id="passcode" name="passcode" type="text" placeholder="XXXX-XXXX" required autofocus />
      <div class="actions">
        <button class="approve" type="submit" name="decision" value="approve">Approve</button>
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

export function renderErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>${BASE_CSS}</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}
