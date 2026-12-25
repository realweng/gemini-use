import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  generateOpaqueToken,
  generatePasscode,
  hashClientSecret,
  isValidCodeChallenge,
  normalizePasscode,
  normalizePublicBaseUrl,
  normalizeResourceUrl,
  safeEqual,
  sha256Hex,
  verifyClientSecret,
  verifyPkceS256,
} from "./oauth-crypto.js";
import { renderApprovalPage, renderErrorPage } from "./oauth-html.js";
import { OAuthStore } from "./oauth-store.js";
import type {
  AccessTokenVerification,
  AuthorizationCodeRecord,
  OAuthClientRecord,
  OAuthProviderOptions,
  PairingState,
  PairingWindowSnapshot,
  PendingAuthRequest,
} from "./oauth-types.js";

const DEFAULT_SCOPE = "mcp:tools";
const AUTH_REQUEST_TTL_MS = 5 * 60 * 1000;
const AUTH_CODE_TTL_MS = 60 * 1000;
const MAX_PENDING_AUTH_REQUESTS = 32;
const MAX_DCR_PER_WINDOW = 10;
const MAX_REDIRECT_URIS_PER_CLIENT = 10;
const MAX_OAUTH_BODY_BYTES = 16 * 1024;
const GOOGLE_OAUTH_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);

function isAllowedRedirectUri(uri: string, customAllowed?: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;

  if (customAllowed && customAllowed.length > 0) {
    return customAllowed.some((rule) => {
      const trimmed = rule.trim();
      if (!trimmed) return false;
      if (trimmed.endsWith("*")) {
        return uri.startsWith(trimmed.slice(0, -1));
      }
      return uri === trimmed;
    });
  }

  // Loopback callbacks (RFC 8252)
  if (parsed.protocol === "http:") {
    const h = parsed.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  }

  // Known Gemini / Google HTTPS callbacks (avoid broad *.googleusercontent.com)
  if (parsed.protocol === "https:") {
    const h = parsed.hostname.toLowerCase();
    if (h === "gemini.google.com" || h.endsWith(".google.com")) {
      return true;
    }
    if (
      GOOGLE_OAUTH_REDIRECT_HOSTS.has(h) &&
      (parsed.pathname.startsWith("/r/") || parsed.pathname.startsWith("/a/")) &&
      parsed.pathname.length > 3
    ) {
      return true;
    }
  }

  return false;
}

async function readBoundedBody(req: IncomingMessage, maxBytes = MAX_OAUTH_BODY_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}

function sendOAuthJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendOAuthHtml(res: ServerResponse, status: number, html: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    // Note: omit `form-action 'self'` because Chromium enforces `form-action`
    // across the entire 302 redirect chain of a form POST, which silently blocks
    // OAuth callbacks to external redirect_uris (e.g. oauth-redirect.googleusercontent.com).
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    ...extraHeaders,
  });
  res.end(html);
}

export class OAuthProvider {
  readonly publicUrl: string;
  readonly mcpResourceUrl: string;
  readonly publicHost: string;
  readonly store: OAuthStore;

  private readonly allowedRedirectUris?: string[];
  private readonly accessTokenTtlSec: number;
  private readonly refreshTokenTtlSec: number;
  private readonly maxRefreshFamilyTtlSec: number;
  private readonly maxPasscodeAttempts: number;
  private readonly lockoutDurationMs: number;
  private readonly defaultPairingTtlSec: number;
  private readonly onFamilyRevoked?: (familyId: string) => void;
  private readonly onAllRevoked?: () => void;

  // Pairing window state (in-memory, Closed-by-Default)
  private pairingState: PairingState = "CLOSED";
  private pairingExpiresAt: number | null = null;
  private lockoutUntil: number | null = null;
  private passcodeSalt: string | null = null;
  private passcodeHash: string | null = null;
  private failedAttempts = 0;
  private registrationsUsed = 0;
  private lastOAuthError: { route: string; status: number; error: string; at: number } | null = null;

  // Short-lived in-memory auth requests & codes
  private readonly pendingAuthRequests = new Map<string, PendingAuthRequest>();
  private readonly authCodes = new Map<string, AuthorizationCodeRecord>();
  private readonly gcTimer: NodeJS.Timeout;

  constructor(options: OAuthProviderOptions) {
    const allowInsecure =
      process.env.GEMINI_USE_ALLOW_INSECURE_HTTP === "true" ||
      process.env.NODE_ENV === "test";
    this.publicUrl = normalizePublicBaseUrl(options.publicUrl, allowInsecure);
    this.mcpResourceUrl = `${this.publicUrl}/mcp`;
    this.publicHost = new URL(this.publicUrl).host.toLowerCase();
    this.allowedRedirectUris = options.allowedRedirectUris;
    this.accessTokenTtlSec = options.accessTokenTtlSec ?? 900; // 15m
    this.refreshTokenTtlSec = options.refreshTokenTtlSec ?? 30 * 24 * 3600; // 30d
    this.maxRefreshFamilyTtlSec = options.maxRefreshFamilyTtlSec ?? 90 * 24 * 3600; // 90d
    this.maxPasscodeAttempts = options.maxPasscodeAttempts ?? 5;
    this.lockoutDurationMs = (options.lockoutDurationSec ?? 60) * 1000;
    this.defaultPairingTtlSec = options.defaultPairingTtlSec ?? 300;
    this.onFamilyRevoked = options.onFamilyRevoked;
    this.onAllRevoked = options.onAllRevoked;

    this.store = new OAuthStore(options.stateDir);
    this.store.purgeExpired();

    if (options.preconfiguredClientId && options.preconfiguredClientSecret) {
      this.store.upsertClient({
        clientId: options.preconfiguredClientId,
        clientSecretHash: hashClientSecret(options.preconfiguredClientSecret),
        clientName: "Preconfigured Gemini Client",
        redirectUris: options.allowedRedirectUris ?? [],
        tokenEndpointAuth: "client_secret_post",
        createdAt: Date.now(),
        revokedAt: null,
      });
    }

    this.gcTimer = setInterval(() => this.runGc(), 60_000);
    this.gcTimer.unref();
  }

  close(): void {
    clearInterval(this.gcTimer);
    this.closePairingWindow();
    this.store.close();
  }

  getPairingSnapshot(): PairingWindowSnapshot {
    this.refreshPairingState();
    return {
      state: this.pairingState,
      expiresAt: this.pairingExpiresAt,
      lockoutUntil: this.lockoutUntil,
      failedAttempts: this.failedAttempts,
      registrationsUsed: this.registrationsUsed,
    };
  }

  getLastOAuthError(): { route: string; status: number; error: string; at: number } | null {
    return this.lastOAuthError;
  }

  private recordOAuthError(route: string, status: number, error: string): void {
    this.lastOAuthError = { route, status, error, at: Date.now() };
  }

  openPairingWindow(ttlSec = this.defaultPairingTtlSec): {
    passcode: string;
    expiresAt: number;
    publicUrl: string;
    mcpUrl: string;
  } {
    const safeTtl =
      typeof ttlSec === "number" && Number.isFinite(ttlSec) ? ttlSec : this.defaultPairingTtlSec;
    const clampedTtl = Math.max(30, Math.min(900, Math.floor(safeTtl)));
    const passcode = generatePasscode();
    const salt = crypto.randomBytes(16).toString("hex");
    const expiresAt = Date.now() + clampedTtl * 1000;

    this.pairingState = "OPEN";
    this.pairingExpiresAt = expiresAt;
    this.lockoutUntil = null;
    this.passcodeSalt = salt;
    this.passcodeHash = sha256Hex(`${salt}:${normalizePasscode(passcode)}`);
    this.failedAttempts = 0;
    this.registrationsUsed = 0;
    this.lastOAuthError = null;

    this.store.audit("pair_open", null, null, { ttlSec: clampedTtl });
    return {
      passcode,
      expiresAt,
      publicUrl: this.publicUrl,
      mcpUrl: this.mcpResourceUrl,
    };
  }

  closePairingWindow(): void {
    this.pairingState = "CLOSED";
    this.pairingExpiresAt = null;
    this.passcodeSalt = null;
    this.passcodeHash = null;
    this.failedAttempts = 0;
    this.registrationsUsed = 0;
    this.pendingAuthRequests.clear();
  }

  revokeClient(clientId: string): string[] {
    const families = this.store.revokeClient(clientId);
    for (const fam of families) {
      this.onFamilyRevoked?.(fam);
    }
    return families;
  }

  revokeAll(keepClients = false): { revokedTokens: number; revokedClients: number } {
    this.closePairingWindow();
    this.authCodes.clear();
    const result = this.store.revokeAll(keepClients);
    this.onAllRevoked?.();
    return result;
  }

  getWwwAuthenticateHeader(invalidToken = false): string {
    const meta = `${this.publicUrl}/.well-known/oauth-protected-resource`;
    return invalidToken
      ? `Bearer realm="gemini-use", resource_metadata="${meta}", error="invalid_token"`
      : `Bearer realm="gemini-use", resource_metadata="${meta}"`;
  }

  verifyBearerHeader(authHeader?: string): AccessTokenVerification {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return {
        valid: false,
        error: "invalid_token",
        errorDescription: "Missing Bearer token",
      };
    }
    const rawToken = authHeader.slice("Bearer ".length).trim();
    if (!rawToken) {
      return {
        valid: false,
        error: "invalid_token",
        errorDescription: "Empty Bearer token",
      };
    }
    const record = this.store.verifyAccessToken(rawToken, this.mcpResourceUrl);
    if (!record) {
      return {
        valid: false,
        error: "invalid_token",
        errorDescription: "Bearer token is invalid, expired, or revoked",
      };
    }
    return {
      valid: true,
      clientId: record.clientId,
      familyId: record.familyId,
      scope: record.scope,
    };
  }

  /**
   * Handles /.well-known/oauth-* and /oauth/* routes.
   * Returns true if the request was handled.
   */
  async handleRequest(req: IncomingMessage, res: ServerResponse, urlObj: URL): Promise<boolean> {
    const p = urlObj.pathname;

    if (
      (p === "/.well-known/oauth-protected-resource" ||
        p === "/.well-known/oauth-protected-resource/mcp") &&
      req.method === "GET"
    ) {
      sendOAuthJson(res, 200, {
        resource: this.mcpResourceUrl,
        authorization_servers: [this.publicUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: [DEFAULT_SCOPE],
      });
      return true;
    }

    if (p === "/.well-known/oauth-authorization-server" && req.method === "GET") {
      sendOAuthJson(res, 200, {
        issuer: this.publicUrl,
        authorization_endpoint: `${this.publicUrl}/oauth/authorize`,
        token_endpoint: `${this.publicUrl}/oauth/token`,
        registration_endpoint: `${this.publicUrl}/oauth/register`,
        revocation_endpoint: `${this.publicUrl}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        revocation_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        scopes_supported: [DEFAULT_SCOPE],
      });
      return true;
    }

    if (p === "/oauth/register" && req.method === "POST") {
      await this.handleRegister(req, res);
      return true;
    }

    if (p === "/oauth/authorize" && req.method === "GET") {
      this.handleAuthorizeGet(req, res, urlObj);
      return true;
    }

    if (p === "/oauth/authorize" && req.method === "POST") {
      await this.handleAuthorizePost(req, res);
      return true;
    }

    if (p === "/oauth/token" && req.method === "POST") {
      await this.handleToken(req, res);
      return true;
    }

    if (p === "/oauth/revoke" && req.method === "POST") {
      await this.handleRevoke(req, res);
      return true;
    }

    return false;
  }

  private refreshPairingState(): void {
    const now = Date.now();
    if (this.pairingState === "OPEN" && this.pairingExpiresAt !== null && now >= this.pairingExpiresAt) {
      this.closePairingWindow();
    } else if (
      this.pairingState === "LOCKED_OUT" &&
      this.lockoutUntil !== null &&
      now >= this.lockoutUntil
    ) {
      this.pairingState = "CLOSED";
      this.lockoutUntil = null;
    }
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.refreshPairingState();
    if (this.pairingState === "LOCKED_OUT") {
      this.recordOAuthError("/oauth/register", 429, "pairing_locked");
      sendOAuthJson(res, 429, {
        error: "temporarily_unavailable",
        error_description: "Pairing is temporarily locked out due to repeated failed attempts.",
      });
      return;
    }
    if (this.pairingState !== "OPEN") {
      this.recordOAuthError("/oauth/register", 403, "pairing_window_closed");
      sendOAuthJson(res, 403, {
        error: "access_denied",
        error_description:
          "Pairing window is closed. Run `gemini-use oauth pair` on the host machine first.",
      });
      return;
    }
    if (this.registrationsUsed >= MAX_DCR_PER_WINDOW) {
      this.recordOAuthError("/oauth/register", 429, "max_dcr_reached");
      sendOAuthJson(res, 429, {
        error: "too_many_requests",
        error_description: "Maximum dynamic registrations per pairing window reached.",
      });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      const raw = await readBoundedBody(req);
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      const status = err instanceof Error && err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400;
      sendOAuthJson(res, status, { error: "invalid_client_metadata" });
      return;
    }

    const redirectUris = Array.isArray(payload.redirect_uris)
      ? payload.redirect_uris.filter((u): u is string => typeof u === "string")
      : [];
    if (
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS_PER_CLIENT ||
      !redirectUris.every((u) => isAllowedRedirectUri(u, this.allowedRedirectUris))
    ) {
      console.error(
        `[gemini-use-oauth] Rejected registration redirect_uris: ${JSON.stringify(redirectUris)}`
      );
      sendOAuthJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description:
          "One or more redirect_uris are not allowed. Configure --oauth-redirect-uris if needed.",
      });
      return;
    }

    const requestedAuth =
      typeof payload.token_endpoint_auth_method === "string"
        ? payload.token_endpoint_auth_method
        : "none";
    const tokenEndpointAuth: OAuthClientRecord["tokenEndpointAuth"] =
      requestedAuth === "client_secret_basic" || requestedAuth === "client_secret_post"
        ? requestedAuth
        : "none";

    const clientName =
      typeof payload.client_name === "string" && payload.client_name.trim()
        ? payload.client_name.trim().slice(0, 100)
        : "MCP Client";

    const clientId = `gu_cli_${crypto.randomBytes(12).toString("hex")}`;
    const rawSecret =
      tokenEndpointAuth === "none" ? undefined : generateOpaqueToken("gu_sec_", 32);

    this.store.upsertClient({
      clientId,
      clientSecretHash: rawSecret ? hashClientSecret(rawSecret) : null,
      clientName,
      redirectUris,
      tokenEndpointAuth,
      createdAt: Date.now(),
      revokedAt: null,
    });
    this.registrationsUsed++;

    sendOAuthJson(res, 201, {
      client_id: clientId,
      ...(rawSecret ? { client_secret: rawSecret } : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: tokenEndpointAuth,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  private handleAuthorizeGet(_req: IncomingMessage, res: ServerResponse, urlObj: URL): void {
    this.refreshPairingState();
    if (this.pairingState === "LOCKED_OUT") {
      sendOAuthHtml(
        res,
        429,
        renderErrorPage(
          "Pairing Locked",
          "Too many failed passcode attempts. Wait for the cooldown period or re-open pairing from your local terminal."
        )
      );
      return;
    }
    if (this.pairingState !== "OPEN") {
      sendOAuthHtml(
        res,
        403,
        renderErrorPage(
          "Pairing Window Closed",
          "Remote pairing is closed by default. Run `gemini-use oauth pair` on your host machine to open a 5-minute pairing window."
        )
      );
      return;
    }

    const q = urlObj.searchParams;
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const responseType = q.get("response_type") ?? "";
    const codeChallenge = q.get("code_challenge") ?? "";
    const codeChallengeMethod = q.get("code_challenge_method") ?? "";
    const state = q.get("state") ?? undefined;
    const scope = (q.get("scope") ?? DEFAULT_SCOPE).trim() || DEFAULT_SCOPE;
    const rawResource = q.get("resource");

    // 1. Validate client & redirect_uri BEFORE ever redirecting (prevents Open Redirect)
    const client = this.store.getClient(clientId);
    if (!client || client.revokedAt !== null) {
      this.recordOAuthError("/oauth/authorize", 400, "unknown_or_revoked_client");
      sendOAuthHtml(res, 400, renderErrorPage("Invalid Client", "Unknown or revoked client_id."));
      return;
    }
    const redirectAllowed =
      client.redirectUris.length > 0
        ? client.redirectUris.includes(redirectUri)
        : isAllowedRedirectUri(redirectUri, this.allowedRedirectUris);
    if (!redirectUri || !redirectAllowed) {
      console.error(`[gemini-use-oauth] Rejected authorize redirect_uri: ${redirectUri}`);
      sendOAuthHtml(
        res,
        400,
        renderErrorPage("Invalid Redirect URI", "The redirect_uri is not registered or not allowed.")
      );
      return;
    }

    // 2. Validate response_type, PKCE S256, and optional RFC 8707 resource
    if (responseType !== "code") {
      this.redirectWithError(res, redirectUri, "unsupported_response_type", "Only response_type=code is supported.", state);
      return;
    }
    if (codeChallengeMethod !== "S256" || !isValidCodeChallenge(codeChallenge)) {
      this.redirectWithError(res, redirectUri, "invalid_request", "PKCE S256 code_challenge is required.", state);
      return;
    }

    let resource = this.mcpResourceUrl;
    if (rawResource) {
      const norm = normalizeResourceUrl(rawResource);
      if (!norm || (norm !== this.mcpResourceUrl && norm !== this.publicUrl)) {
        this.redirectWithError(res, redirectUri, "invalid_target", "Invalid RFC 8707 resource parameter.", state);
        return;
      }
      resource = this.mcpResourceUrl;
    }

    if (this.pendingAuthRequests.size >= MAX_PENDING_AUTH_REQUESTS) {
      const oldestKey = this.pendingAuthRequests.keys().next().value;
      if (oldestKey) this.pendingAuthRequests.delete(oldestKey);
    }

    const authRequestId = crypto.randomBytes(16).toString("base64url");
    const csrfToken = crypto.randomBytes(16).toString("base64url");
    this.pendingAuthRequests.set(authRequestId, {
      id: authRequestId,
      csrfTokenHash: sha256Hex(csrfToken),
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      codeChallenge,
      state,
      scope,
      resource,
      expiresAt: Date.now() + AUTH_REQUEST_TTL_MS,
    });

    const isHttps = this.publicUrl.startsWith("https://");
    const cookieName = isHttps ? "__Host-gu_csrf" : "gu_csrf";
    const cookieFlags = isHttps
      ? "HttpOnly; SameSite=Strict; Secure; Path=/"
      : "HttpOnly; SameSite=Strict; Path=/";

    sendOAuthHtml(
      res,
      200,
      renderApprovalPage({
        authRequestId,
        csrfToken,
        clientName: client.clientName,
        clientId: client.clientId,
        redirectUri,
        scope,
      }),
      { "Set-Cookie": `${cookieName}=${csrfToken}; ${cookieFlags}` }
    );
  }

  private async handleAuthorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.refreshPairingState();
    if (this.pairingState !== "OPEN") {
      sendOAuthHtml(
        res,
        this.pairingState === "LOCKED_OUT" ? 429 : 403,
        renderErrorPage("Pairing Unavailable", "The pairing window is closed or temporarily locked.")
      );
      return;
    }

    // CSRF origin/fetch-site check
    const origin = req.headers.origin;
    if (origin && origin !== new URL(this.publicUrl).origin) {
      sendOAuthHtml(res, 403, renderErrorPage("Forbidden", "Cross-origin submission rejected."));
      return;
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      sendOAuthHtml(res, 403, renderErrorPage("Forbidden", "Cross-site submission rejected."));
      return;
    }

    let form: URLSearchParams;
    try {
      const raw = await readBoundedBody(req, 8 * 1024);
      form = new URLSearchParams(raw);
    } catch {
      sendOAuthHtml(res, 400, renderErrorPage("Bad Request", "Invalid form submission."));
      return;
    }

    const authRequestId = form.get("auth_request_id") ?? "";
    const formCsrf = form.get("csrf_token") ?? "";
    const decision = form.get("decision") ?? "";
    const passcodeInput = form.get("passcode") ?? "";

    const pending = this.pendingAuthRequests.get(authRequestId);
    if (!pending || pending.expiresAt <= Date.now()) {
      this.pendingAuthRequests.delete(authRequestId);
      sendOAuthHtml(res, 400, renderErrorPage("Expired Request", "Authorization request expired. Please retry."));
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const cookieName = this.publicUrl.startsWith("https://") ? "__Host-gu_csrf" : "gu_csrf";
    const cookieCsrf = cookies[cookieName] ?? "";

    if (
      !formCsrf ||
      !cookieCsrf ||
      !safeEqual(formCsrf, cookieCsrf) ||
      !safeEqual(sha256Hex(formCsrf), pending.csrfTokenHash)
    ) {
      sendOAuthHtml(res, 403, renderErrorPage("Invalid CSRF Token", "CSRF verification failed."));
      return;
    }

    if (decision === "deny") {
      this.pendingAuthRequests.delete(authRequestId);
      this.redirectWithError(res, pending.redirectUri, "access_denied", "User denied authorization.", pending.state);
      return;
    }

    const expectedHash = this.passcodeHash;
    const salt = this.passcodeSalt;
    const actualHash = salt ? sha256Hex(`${salt}:${normalizePasscode(passcodeInput)}`) : "";

    if (!expectedHash || !safeEqual(actualHash, expectedHash)) {
      this.failedAttempts++;
      this.store.audit("pair_fail", pending.clientId, req.socket.remoteAddress ?? null, {
        attempts: this.failedAttempts,
      });

      if (this.failedAttempts >= this.maxPasscodeAttempts) {
        this.closePairingWindow();
        this.pairingState = "LOCKED_OUT";
        this.lockoutUntil = Date.now() + this.lockoutDurationMs;
        sendOAuthHtml(
          res,
          429,
          renderErrorPage(
            "Pairing Locked",
            "Too many incorrect passcode attempts. Pairing has been locked for 60 seconds."
          )
        );
        return;
      }

      const remaining = this.maxPasscodeAttempts - this.failedAttempts;
      sendOAuthHtml(
        res,
        401,
        renderApprovalPage({
          authRequestId: pending.id,
          csrfToken: formCsrf,
          clientName: pending.clientName,
          clientId: pending.clientId,
          redirectUri: pending.redirectUri,
          scope: pending.scope,
          errorMessage: `Incorrect passcode. ${remaining} attempt(s) remaining.`,
        })
      );
      return;
    }

    // Passcode verified! Issue single-use authorization code and immediately close pairing window.
    const rawCode = generateOpaqueToken("gu_code_", 32);
    const codeHash = sha256Hex(rawCode);
    this.authCodes.set(codeHash, {
      codeHash,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
      resource: pending.resource,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      consumed: false,
    });

    this.lastOAuthError = null;
    this.store.audit("pair_success", pending.clientId, req.socket.remoteAddress ?? null);
    this.closePairingWindow();

    const redirectUrl = new URL(pending.redirectUri);
    redirectUrl.searchParams.set("code", rawCode);
    if (pending.state) {
      redirectUrl.searchParams.set("state", pending.state);
    }
    res.writeHead(302, {
      Location: redirectUrl.toString(),
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    });
    res.end();
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let form: URLSearchParams;
    try {
      const raw = await readBoundedBody(req);
      form = new URLSearchParams(raw);
    } catch (err) {
      const status = err instanceof Error && err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400;
      sendOAuthJson(res, status, { error: "invalid_request" });
      return;
    }

    const clientAuth = this.authenticateClient(req, form);
    if (!clientAuth.ok || !clientAuth.client) {
      sendOAuthJson(
        res,
        clientAuth.status,
        {
          error: clientAuth.error,
          error_description: clientAuth.description,
        },
        clientAuth.wwwAuthenticate ? { "WWW-Authenticate": clientAuth.wwwAuthenticate } : undefined
      );
      return;
    }
    const client = clientAuth.client;
    const grantType = form.get("grant_type") ?? "";

    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const codeVerifier = form.get("code_verifier") ?? "";
      const rawResource = form.get("resource");

      const codeHash = sha256Hex(code);
      const record = this.authCodes.get(codeHash);
      if (!record) {
        sendOAuthJson(res, 400, {
          error: "invalid_grant",
          error_description: "Authorization code is invalid or expired.",
        });
        return;
      }

      // RFC 6749 §10.5 replay detection: revoke tokens previously issued by this code
      if (record.consumed) {
        if (record.issuedFamilyId) {
          this.store.revokeFamily(record.issuedFamilyId);
          this.onFamilyRevoked?.(record.issuedFamilyId);
        }
        this.store.audit("code_reuse_detected", client.clientId, req.socket.remoteAddress ?? null);
        sendOAuthJson(res, 400, {
          error: "invalid_grant",
          error_description: "Authorization code already consumed; issued session revoked.",
        });
        return;
      }

      record.consumed = true;

      if (record.expiresAt <= Date.now()) {
        sendOAuthJson(res, 400, {
          error: "invalid_grant",
          error_description: "Authorization code expired.",
        });
        return;
      }
      if (record.clientId !== client.clientId || record.redirectUri !== redirectUri) {
        sendOAuthJson(res, 400, {
          error: "invalid_grant",
          error_description: "Client or redirect_uri mismatch.",
        });
        return;
      }
      if (rawResource) {
        const norm = normalizeResourceUrl(rawResource);
        if (!norm || (norm !== record.resource && norm !== this.publicUrl)) {
          sendOAuthJson(res, 400, {
            error: "invalid_target",
            error_description: "Resource parameter mismatch.",
          });
          return;
        }
      }
      if (!verifyPkceS256(codeVerifier, record.codeChallenge)) {
        sendOAuthJson(res, 400, {
          error: "invalid_grant",
          error_description: "PKCE code_verifier verification failed.",
        });
        return;
      }

      const pair = this.store.issueTokenPair({
        clientId: client.clientId,
        resource: record.resource,
        scope: record.scope,
        accessTokenTtlSec: this.accessTokenTtlSec,
        refreshTokenTtlSec: this.refreshTokenTtlSec,
      });
      record.issuedFamilyId = pair.familyId;

      sendOAuthJson(res, 200, {
        access_token: pair.accessToken,
        token_type: "Bearer",
        expires_in: pair.expiresIn,
        refresh_token: pair.refreshToken,
        scope: pair.scope,
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token") ?? "";
      const rawResource = form.get("resource");
      let expectedResource: string | undefined;
      if (rawResource) {
        const norm = normalizeResourceUrl(rawResource);
        if (!norm || (norm !== this.mcpResourceUrl && norm !== this.publicUrl)) {
          sendOAuthJson(res, 400, {
            error: "invalid_target",
            error_description: "Resource parameter mismatch.",
          });
          return;
        }
        expectedResource = this.mcpResourceUrl;
      }

      const rotated = this.store.rotateRefreshToken({
        rawRefreshToken: refreshToken,
        clientId: client.clientId,
        expectedResource,
        accessTokenTtlSec: this.accessTokenTtlSec,
        refreshTokenTtlSec: this.refreshTokenTtlSec,
        maxRefreshFamilyTtlSec: this.maxRefreshFamilyTtlSec,
      });

      if (!rotated.ok || !rotated.pair) {
        if (rotated.reuseDetected && rotated.familyId) {
          this.onFamilyRevoked?.(rotated.familyId);
        }
        sendOAuthJson(res, 400, {
          error: "invalid_grant",
          error_description: rotated.error ?? "Refresh token rejected.",
        });
        return;
      }

      sendOAuthJson(res, 200, {
        access_token: rotated.pair.accessToken,
        token_type: "Bearer",
        expires_in: rotated.pair.expiresIn,
        refresh_token: rotated.pair.refreshToken,
        scope: rotated.pair.scope,
      });
      return;
    }

    sendOAuthJson(res, 400, {
      error: "unsupported_grant_type",
      error_description: "Only authorization_code and refresh_token are supported.",
    });
  }

  private async handleRevoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let form: URLSearchParams;
    try {
      const raw = await readBoundedBody(req);
      form = new URLSearchParams(raw);
    } catch {
      sendOAuthJson(res, 400, { error: "invalid_request" });
      return;
    }

    const clientAuth = this.authenticateClient(req, form);
    if (!clientAuth.ok || !clientAuth.client) {
      sendOAuthJson(
        res,
        clientAuth.status,
        {
          error: clientAuth.error,
          error_description: clientAuth.description,
        },
        clientAuth.wwwAuthenticate ? { "WWW-Authenticate": clientAuth.wwwAuthenticate } : undefined
      );
      return;
    }

    const token = form.get("token") ?? "";
    if (token) {
      const { revokedFamilyId } = this.store.revokeToken(token, clientAuth.client.clientId);
      if (revokedFamilyId) {
        this.onFamilyRevoked?.(revokedFamilyId);
      }
    }
    sendOAuthJson(res, 200, { ok: true });
  }

  private authenticateClient(
    req: IncomingMessage,
    form: URLSearchParams
  ): {
    ok: boolean;
    status: number;
    error?: string;
    description?: string;
    wwwAuthenticate?: string;
    client?: OAuthClientRecord;
  } {
    const authHeader = req.headers.authorization;
    const hasBasic = Boolean(authHeader && authHeader.startsWith("Basic "));
    const formClientId = form.get("client_id");
    const formClientSecret = form.get("client_secret");
    const basicChallenge = hasBasic ? 'Basic realm="gemini-use"' : undefined;

    if (hasBasic && formClientSecret) {
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        description: "Do not combine Basic auth and form client_secret.",
      };
    }

    let clientId = formClientId ?? "";
    let clientSecret = formClientSecret ?? undefined;

    if (hasBasic && authHeader) {
      try {
        const decoded = Buffer.from(authHeader.slice("Basic ".length).trim(), "base64").toString(
          "utf8"
        );
        const idx = decoded.indexOf(":");
        if (idx <= 0) {
          return {
            ok: false,
            status: 401,
            error: "invalid_client",
            description: "Malformed Basic auth.",
            wwwAuthenticate: basicChallenge,
          };
        }
        clientId = decodeURIComponent(decoded.slice(0, idx));
        clientSecret = decodeURIComponent(decoded.slice(idx + 1));
      } catch {
        return {
          ok: false,
          status: 401,
          error: "invalid_client",
          description: "Invalid Basic auth.",
          wwwAuthenticate: basicChallenge,
        };
      }
    }

    if (!clientId) {
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        description: "Missing client_id.",
        wwwAuthenticate: basicChallenge,
      };
    }

    const client = this.store.getClient(clientId);
    if (!client || client.revokedAt !== null) {
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        description: "Unknown or revoked client.",
        wwwAuthenticate: basicChallenge,
      };
    }

    if (client.tokenEndpointAuth === "client_secret_basic" && !hasBasic) {
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        description: "Client requires HTTP Basic authentication.",
        wwwAuthenticate: 'Basic realm="gemini-use"',
      };
    }
    if (client.tokenEndpointAuth === "client_secret_post" && hasBasic) {
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        description: "Client requires client_secret_post authentication.",
        wwwAuthenticate: basicChallenge,
      };
    }

    if (client.clientSecretHash) {
      if (!clientSecret || !verifyClientSecret(clientSecret, client.clientSecretHash)) {
        return {
          ok: false,
          status: 401,
          error: "invalid_client",
          description: "Invalid client credentials.",
          wwwAuthenticate: basicChallenge,
        };
      }
    }

    return { ok: true, status: 200, client };
  }

  private redirectWithError(
    res: ServerResponse,
    redirectUri: string,
    error: string,
    description: string,
    state?: string
  ): void {
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    url.searchParams.set("error_description", description);
    if (state) url.searchParams.set("state", state);
    res.writeHead(302, {
      Location: url.toString(),
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    });
    res.end();
  }

  private runGc(): void {
    const now = Date.now();
    this.refreshPairingState();
    for (const [id, req] of this.pendingAuthRequests) {
      if (req.expiresAt <= now) this.pendingAuthRequests.delete(id);
    }
    for (const [hash, code] of this.authCodes) {
      if (code.expiresAt + 5 * 60 * 1000 <= now) this.authCodes.delete(hash);
    }
    this.store.purgeExpired();
  }
}
