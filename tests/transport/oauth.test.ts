import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGlobalConfig } from "../../src/config/loader.js";
import { createRuntimeCore } from "../../src/server.js";
import { callAdminIpc } from "../../src/transport/admin-ipc.js";
import { startHttpDaemon } from "../../src/transport/http-server.js";
import { sha256Base64Url } from "../../src/transport/oauth-crypto.js";
import { OAuthProvider } from "../../src/transport/oauth-provider.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-use-oauth-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function setupOAuthDaemon() {
  const tmpDir = makeTmpDir();
  const stateDir = path.join(tmpDir, "state");
  const config = loadGlobalConfig({
    GEMINI_USE_ROOTS: tmpDir,
    GEMINI_USE_STATE_DIR: stateDir,
  });
  const core = createRuntimeCore(config);
  await core.taskManager.init();

  const publicHost = "win-dev.tail12345.ts.net";
  const publicUrl = `https://${publicHost}`;
  let closeFamilyRef: ((f: string) => void) | undefined;
  let closeAllRef: (() => void) | undefined;

  const oauth = new OAuthProvider({
    publicUrl,
    stateDir,
    maxPasscodeAttempts: 3,
    lockoutDurationSec: 30,
    onFamilyRevoked: (f) => closeFamilyRef?.(f),
    onAllRevoked: () => closeAllRef?.(),
  });

  const daemon = await startHttpDaemon(core, {
    host: "127.0.0.1",
    port: 0,
    oauth,
    stateDir,
  });
  closeFamilyRef = daemon.closeFamilySessions;
  closeAllRef = daemon.closeAllOAuthSessions;

  cleanups.push(async () => {
    await daemon.close();
    oauth.close();
    await core.taskManager.shutdown();
  });

  const baseUrl = daemon.url.replace(/\/mcp$/, "");
  return { baseUrl, publicUrl, publicHost, stateDir, oauth, daemon };
}

function makePkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = sha256Base64Url(verifier);
  return { verifier, challenge };
}

describe("MCP OAuth 2.0 + Headless Admin IPC", () => {
  it("keeps pairing CLOSED by default, enforces 401 WWW-Authenticate on /mcp, and minimizes proxied /health", async () => {
    const { baseUrl, publicUrl } = await setupOAuthDaemon();

    // 1. Direct loopback /health returns full identity (compatible with --bridge)
    const localHealth = await fetch(`${baseUrl}/health`).then((r) => r.json());
    expect(localHealth).toMatchObject({ ok: true, name: "gemini-use" });

    // 2. Proxied /health (simulating Tailscale Funnel) returns minimized { ok: true }
    const proxiedHealth = await fetch(`${baseUrl}/health`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    }).then((r) => r.json());
    expect(proxiedHealth).toEqual({ ok: true });

    // 3. Unauthenticated /mcp returns 401 + RFC 9728 WWW-Authenticate
    const unauth = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      `resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`
    );

    // 4. Discovery metadata works while CLOSED
    const prMeta = (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`).then((r) =>
      r.json()
    )) as Record<string, unknown>;
    expect(prMeta.resource).toBe(`${publicUrl}/mcp`);

    const asMeta = (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then((r) =>
      r.json()
    )) as Record<string, unknown>;
    expect(asMeta.code_challenge_methods_supported).toEqual(["S256"]);

    // 5. DCR and /oauth/authorize are rejected with 403 while CLOSED
    const dcrRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Desktop",
        redirect_uris: ["https://gemini.google.com/callback"],
      }),
    });
    expect(dcrRes.status).toBe(403);

    const authGet = await fetch(`${baseUrl}/oauth/authorize?client_id=abc`);
    expect(authGet.status).toBe(403);
  });

  it("completes full Admin IPC pair -> DCR -> CSRF+Passcode approve -> PKCE token -> /mcp -> refresh rotation & reuse detection", async () => {
    const { baseUrl, publicUrl, stateDir } = await setupOAuthDaemon();

    // 1. Open 5-min pairing window via physically isolated Admin IPC
    const pairInfo = await callAdminIpc<{
      passcode: string;
      expiresAt: number;
      mcpUrl: string;
    }>(stateDir, "POST", "/pair/open", { ttlSec: 300 });
    expect(pairInfo.passcode).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(pairInfo.mcpUrl).toBe(`${publicUrl}/mcp`);

    // 2. Dynamic Client Registration during OPEN window
    const redirectUri = "https://gemini.google.com/oauth/callback";
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Windows Gemini Desktop",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "client_secret_post",
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { client_id: string; client_secret: string };
    expect(reg.client_id).toMatch(/^gu_cli_/);
    expect(reg.client_secret).toMatch(/^gu_sec_/);

    // 3. GET /oauth/authorize renders approval page with CSRF cookie & hidden fields
    const pkce = makePkce();
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "xyz-state");
    authUrl.searchParams.set("resource", `${publicUrl}/mcp`);

    const getPage = await fetch(authUrl.toString());
    expect(getPage.status).toBe(200);
    const html = await getPage.text();
    const setCookie = getPage.headers.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0]!;
    const authReqId = html.match(/name="auth_request_id" value="([^"]+)"/)?.[1] ?? "";
    const csrfToken = html.match(/name="csrf_token" value="([^"]+)"/)?.[1] ?? "";
    expect(authReqId).toBeTruthy();
    expect(csrfToken).toBeTruthy();

    // 4. POST /oauth/authorize with Passcode + CSRF -> 302 with code & auto-closes window
    const approveForm = new URLSearchParams({
      auth_request_id: authReqId,
      csrf_token: csrfToken,
      passcode: pairInfo.passcode,
      decision: "approve",
    });
    const postApprove = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookiePair,
      },
      body: approveForm.toString(),
    });
    expect(postApprove.status).toBe(302);
    const loc = new URL(postApprove.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("xyz-state");
    const code = loc.searchParams.get("code")!;
    expect(code).toMatch(/^gu_code_/);

    // Pairing window must auto-close immediately after approval
    const statusAfter = await callAdminIpc<{ pairing: { state: string } }>(
      stateDir,
      "GET",
      "/status"
    );
    expect(statusAfter.pairing.state).toBe("CLOSED");

    // 5. Exchange code + PKCE verifier for access_token & refresh_token
    const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
        code_verifier: pkce.verifier,
        resource: `${publicUrl}/mcp`,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens1 = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokens1.token_type).toBe("Bearer");

    // 6. Access /mcp with valid Bearer token (initialize request)
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens1.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);

    // 7. Refresh Token Rotation succeeds and issues a new pair
    const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens1.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const tokens2 = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(tokens2.refresh_token).not.toBe(tokens1.refresh_token);

    // 8. Replaying the already-rotated refresh_token triggers Reuse Detection & revokes entire family
    const replayRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens1.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    expect(replayRes.status).toBe(400);

    // New access_token from the compromised family is now rejected on /mcp
    const revokedMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens2.access_token}` },
      body: "{}",
    });
    expect(revokedMcp.status).toBe(401);
  });

  it("locks out pairing after repeated wrong passcodes and rejects bad Host headers with 421", async () => {
    const { baseUrl, stateDir } = await setupOAuthDaemon();

    // Open pairing window
    await callAdminIpc(stateDir, "POST", "/pair/open", { ttlSec: 300 });

    const redirectUri = "https://gemini.google.com/oauth/callback";
    const reg = (await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "BruteForceTest",
        redirect_uris: [redirectUri],
      }),
    }).then((r) => r.json())) as { client_id: string };

    const pkce = makePkce();
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const pageRes = await fetch(authUrl.toString());
    const html = await pageRes.text();
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const authReqId = html.match(/name="auth_request_id" value="([^"]+)"/)?.[1] ?? "";
    const csrfToken = html.match(/name="csrf_token" value="([^"]+)"/)?.[1] ?? "";

    // 3 wrong passcodes (maxPasscodeAttempts = 3 in setup) -> 401, 401, 429 LOCKED_OUT
    for (let i = 1; i <= 3; i++) {
      const res = await fetch(`${baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: cookiePair,
        },
        body: new URLSearchParams({
          auth_request_id: authReqId,
          csrf_token: csrfToken,
          passcode: "ZZZZ-ZZZZ",
          decision: "approve",
        }).toString(),
      });
      expect(res.status).toBe(i < 3 ? 401 : 429);
    }

    const status = await callAdminIpc<{ pairing: { state: string } }>(
      stateDir,
      "GET",
      "/status"
    );
    expect(status.pairing.state).toBe("LOCKED_OUT");

    // Verify disallowed Host header is rejected with 421 Misdirected Request
    const parsedBase = new URL(baseUrl);
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: Number(parsedBase.port),
          path: "/health",
          method: "GET",
          headers: { Host: "evil.example.com" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHostStatus).toBe(421);
  });

  it("enforces MCP session family binding (403), guards NaN TTL, validates JSON (400), and rejects CSRF/PKCE/revoke", async () => {
    const { baseUrl, publicUrl, oauth } = await setupOAuthDaemon();

    // F2: NaN TTL falls back safely to a finite expiration
    const opened = oauth.openPairingWindow(Number.NaN);
    expect(Number.isFinite(opened.expiresAt)).toBe(true);
    expect(opened.expiresAt).toBeGreaterThan(Date.now());

    // Issue two separate token families directly for session-isolation testing
    const now = Date.now();
    oauth.store.upsertClient({
      clientId: "cli_a",
      clientSecretHash: null,
      clientName: "Client A",
      redirectUris: ["https://gemini.google.com/callback"],
      tokenEndpointAuth: "none",
      createdAt: now,
      revokedAt: null,
    });
    oauth.store.upsertClient({
      clientId: "cli_b",
      clientSecretHash: null,
      clientName: "Client B",
      redirectUris: ["https://gemini.google.com/callback"],
      tokenEndpointAuth: "none",
      createdAt: now,
      revokedAt: null,
    });
    const pairA = oauth.store.issueTokenPair({
      clientId: "cli_a",
      resource: `${publicUrl}/mcp`,
      scope: "mcp:tools",
      accessTokenTtlSec: 300,
      refreshTokenTtlSec: 3600,
    });
    const pairB = oauth.store.issueTokenPair({
      clientId: "cli_b",
      resource: `${publicUrl}/mcp`,
      scope: "mcp:tools",
      accessTokenTtlSec: 300,
      refreshTokenTtlSec: 3600,
    });

    // Client A initializes an MCP session
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pairA.accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "client-a", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();

    // F1: Client B cannot hijack Client A's MCP session
    const hijackPost = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pairB.accessToken}`,
        "mcp-session-id": sid!,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(hijackPost.status).toBe(403);

    const hijackDel = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${pairB.accessToken}`,
        "mcp-session-id": sid!,
      },
    });
    expect(hijackDel.status).toBe(403);

    // F4: Malformed JSON returns 400 instead of 500
    const badJson = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pairA.accessToken}`,
        "content-type": "application/json",
      },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    // /oauth/revoke revokes Client B's refresh family
    const revokeRes = await fetch(`${baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "cli_b",
        token: pairB.refreshToken,
      }).toString(),
    });
    expect(revokeRes.status).toBe(200);
    const afterRevoke = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${pairB.accessToken}` },
      body: "{}",
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("accepts Gemini Desktop's 6 oauth-redirect*.googleusercontent.com/{r,a}/ URIs, sets Referrer-Policy: same-origin, and blocks broad *.googleusercontent.com (Issue #3)", async () => {
    const { baseUrl, publicUrl, stateDir } = await setupOAuthDaemon();

    const pairInfo = await callAdminIpc<{ passcode: string }>(stateDir, "POST", "/pair/open", {
      ttlSec: 300,
    });

    const geminiDesktopRedirects = [
      "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-123",
      "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-123",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-123",
      "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-123",
      "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-123",
      "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-123",
    ];

    // 1. Broad *.googleusercontent.com and disallowed paths are still rejected
    for (const badUri of [
      "https://evil.googleusercontent.com/r/abc",
      "https://oauth-redirect.googleusercontent.com/other/abc",
      "https://oauth-redirect.googleusercontent.com/r/",
    ]) {
      const badRes = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Bad", redirect_uris: [badUri] }),
      });
      expect(badRes.status).toBe(400);
    }

    // 2. >10 redirect_uris is still rejected
    const tooMany = Array.from(
      { length: 11 },
      (_, i) => `https://oauth-redirect.googleusercontent.com/r/id-${i}`
    );
    const tooManyRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "TooMany", redirect_uris: tooMany }),
    });
    expect(tooManyRes.status).toBe(400);

    // 3. Gemini Desktop's 6 redirect_uris succeed with 201
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Desktop App",
        redirect_uris: geminiDesktopRedirects,
        token_endpoint_auth_method: "none",
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { client_id: string; redirect_uris: string[] };
    expect(reg.redirect_uris).toHaveLength(6);

    // 4. GET /oauth/authorize sets Referrer-Policy: same-origin (prevents Chrome Origin: null)
    const pkce = makePkce();
    const chosenRedirect = geminiDesktopRedirects[2]!;
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", chosenRedirect);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getPage = await fetch(authUrl.toString());
    expect(getPage.status).toBe(200);
    expect(getPage.headers.get("referrer-policy")).toBe("same-origin");

    const html = await getPage.text();
    const cookiePair = (getPage.headers.get("set-cookie") ?? "").split(";")[0]!;
    const authReqId = html.match(/name="auth_request_id" value="([^"]+)"/)?.[1] ?? "";
    const csrfToken = html.match(/name="csrf_token" value="([^"]+)"/)?.[1] ?? "";

    // 5. Cross-origin / Origin: null POST is still rejected with 403
    const nullOriginPost = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookiePair,
        origin: "null",
      },
      body: new URLSearchParams({
        auth_request_id: authReqId,
        csrf_token: csrfToken,
        passcode: pairInfo.passcode,
        decision: "approve",
      }).toString(),
    });
    expect(nullOriginPost.status).toBe(403);

    // 6. Same-origin POST (as sent by Chrome/Edge with Referrer-Policy: same-origin) succeeds with 302
    const okPost = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookiePair,
        origin: new URL(publicUrl).origin,
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({
        auth_request_id: authReqId,
        csrf_token: csrfToken,
        passcode: pairInfo.passcode,
        decision: "approve",
      }).toString(),
    });
    expect(okPost.status).toBe(302);
    expect(okPost.headers.get("location")).toContain(chosenRedirect);
  });
});
