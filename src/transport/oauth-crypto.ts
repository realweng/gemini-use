import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

/**
 * Constant-time string comparison that hashes both inputs first so
 * length differences never leak via timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function hashClientSecret(secret: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(secret, salt, 32).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyClientSecret(secret: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(secret, salt, 32);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Generates an 8-character Crockford Base32 passcode (40 bits of entropy),
 * formatted as XXXX-XXXX for easy terminal-to-browser transcription.
 */
export function generatePasscode(): string {
  const bytes = crypto.randomBytes(8);
  let chars = "";
  for (let i = 0; i < 8; i++) {
    chars += CROCKFORD_ALPHABET[bytes[i]! & 31];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function normalizePasscode(input: string): string {
  return input
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

export function generateOpaqueToken(prefix: string, byteLength = 32): string {
  return `${prefix}${crypto.randomBytes(byteLength).toString("base64url")}`;
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  if (!/^[A-Za-z0-9\-._~]+$/.test(codeVerifier)) return false;
  const computed = sha256Base64Url(codeVerifier);
  return safeEqual(computed, codeChallenge);
}

export function isValidCodeChallenge(challenge: string): boolean {
  return challenge.length >= 43 && challenge.length <= 128 && /^[A-Za-z0-9\-_]+$/.test(challenge);
}

/**
 * Normalizes a URL per RFC 8707 for strict resource comparison.
 * Rejects fragments, userinfo, query strings, or non-http(s) schemes.
 */
export function normalizeResourceUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password || u.hash || u.search) return null;
    if (u.pathname.includes("..")) return null;
    const scheme = u.protocol.toLowerCase();
    const host = u.hostname.toLowerCase();
    const port =
      u.port &&
      !((scheme === "https:" && u.port === "443") || (scheme === "http:" && u.port === "80"))
        ? `:${u.port}`
        : "";
    let pathname = u.pathname;
    if (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    return `${scheme}//${host}${port}${pathname === "/" ? "" : pathname}`;
  } catch {
    return null;
  }
}

export function normalizePublicBaseUrl(raw: string, allowInsecureHttp = false): string {
  const normalized = normalizeResourceUrl(raw);
  if (!normalized) {
    throw new Error(`Invalid public URL: "${raw}"`);
  }
  const parsed = new URL(normalized);
  if (parsed.protocol !== "https:") {
    const isLocal =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (!allowInsecureHttp || !isLocal) {
      throw new Error(`Public URL must use https:// (got "${raw}")`);
    }
  }
  return normalized;
}

/**
 * Best-effort file/directory permission hardening:
 * - POSIX: chmod 0o700 (dir) / 0o600 (file)
 * - Windows: icacls removing inheritance and granting only current user + SYSTEM
 */
export function hardenPermissions(targetPath: string, isDir: boolean): void {
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(targetPath, isDir ? 0o700 : 0o600);
    } catch {
      // Ignore on filesystems that don't support POSIX modes
    }
    return;
  }

  const username = process.env.USERNAME;
  if (!username) return;
  const grantSpec = isDir ? `${username}:(OI)(CI)F` : `${username}:F`;
  const systemSpec = isDir ? "SYSTEM:(OI)(CI)F" : "SYSTEM:F";
  try {
    execFileSync(
      "icacls",
      [targetPath, "/inheritance:r", "/grant:r", grantSpec, systemSpec],
      { stdio: "ignore", windowsHide: true, timeout: 5_000 }
    );
  } catch {
    // Non-fatal if icacls is unavailable in restricted test/sandbox environments
  }
}
