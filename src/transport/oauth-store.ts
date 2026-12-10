import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateOpaqueToken, hardenPermissions, sha256Hex } from "./oauth-crypto.js";
import type { OAuthClientRecord, OAuthTokenRecord } from "./oauth-types.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id           TEXT PRIMARY KEY,
  client_secret_hash  TEXT,
  client_name         TEXT NOT NULL,
  redirect_uris_json  TEXT NOT NULL,
  token_endpoint_auth TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  revoked_at          INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash          TEXT PRIMARY KEY,
  token_type          TEXT NOT NULL CHECK (token_type IN ('access', 'refresh')),
  family_id           TEXT NOT NULL,
  client_id           TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  resource            TEXT NOT NULL,
  scope               TEXT NOT NULL,
  issued_at           INTEGER NOT NULL,
  family_created_at   INTEGER,
  expires_at          INTEGER NOT NULL,
  consumed_at         INTEGER,
  revoked_at          INTEGER
);

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires_at);

CREATE TABLE IF NOT EXISTS oauth_audit_log (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                  INTEGER NOT NULL,
  event_type          TEXT NOT NULL,
  client_id           TEXT,
  remote_ip           TEXT,
  detail_json         TEXT
);
`;

interface RawClientRow {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string;
  redirect_uris_json: string;
  token_endpoint_auth: "none" | "client_secret_post" | "client_secret_basic";
  created_at: number;
  revoked_at: number | null;
}

interface RawTokenRow {
  token_hash: string;
  token_type: "access" | "refresh";
  family_id: string;
  client_id: string;
  resource: string;
  scope: string;
  issued_at: number;
  family_created_at: number | null;
  expires_at: number;
  consumed_at: number | null;
  revoked_at: number | null;
}

export interface IssuedTokenPair {
  accessToken: string;
  refreshToken: string;
  familyId: string;
  expiresIn: number;
  scope: string;
}

export interface RotateResult {
  ok: boolean;
  reuseDetected?: boolean;
  familyId?: string;
  pair?: IssuedTokenPair;
  error?: string;
}

export class OAuthStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    hardenPermissions(stateDir, true);
    this.dbPath = path.join(stateDir, "oauth.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
    this.runMigrations();
    hardenPermissions(this.dbPath, false);
  }

  private runMigrations(): void {
    const cols = this.db
      .prepare("PRAGMA table_info(oauth_tokens)")
      .all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "family_created_at")) {
      this.db.exec("ALTER TABLE oauth_tokens ADD COLUMN family_created_at INTEGER;");
    }
    this.db.exec(`
      UPDATE oauth_tokens
      SET family_created_at = (
        SELECT MIN(t2.issued_at) FROM oauth_tokens t2 WHERE t2.family_id = oauth_tokens.family_id
      )
      WHERE family_created_at IS NULL;
    `);
    // Prevent pre-v0.7.3 rotated-out confidential refresh tokens from being resurrected
    this.db.exec(`
      UPDATE oauth_tokens
      SET revoked_at = COALESCE(revoked_at, consumed_at)
      WHERE token_type = 'refresh'
        AND consumed_at IS NOT NULL
        AND revoked_at IS NULL
        AND client_id IN (
          SELECT client_id FROM oauth_clients
          WHERE token_endpoint_auth != 'none' AND client_secret_hash IS NOT NULL
        );
    `);
  }

  upsertClient(client: OAuthClientRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO oauth_clients (
        client_id, client_secret_hash, client_name, redirect_uris_json,
        token_endpoint_auth, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        client_secret_hash = excluded.client_secret_hash,
        client_name = excluded.client_name,
        redirect_uris_json = excluded.redirect_uris_json,
        token_endpoint_auth = excluded.token_endpoint_auth,
        revoked_at = excluded.revoked_at
    `);
    stmt.run(
      client.clientId,
      client.clientSecretHash,
      client.clientName,
      JSON.stringify(client.redirectUris),
      client.tokenEndpointAuth,
      client.createdAt,
      client.revokedAt
    );
  }

  getClient(clientId: string): OAuthClientRecord | null {
    const row = this.db
      .prepare("SELECT * FROM oauth_clients WHERE client_id = ?")
      .get(clientId) as unknown as RawClientRow | undefined;
    if (!row) return null;
    return this.mapClient(row);
  }

  listClients(): Array<OAuthClientRecord & { activeFamilies: number }> {
    const rows = this.db
      .prepare("SELECT * FROM oauth_clients ORDER BY created_at DESC")
      .all() as unknown as RawClientRow[];
    const now = Date.now();
    const countStmt = this.db.prepare(`
      SELECT COUNT(DISTINCT family_id) as cnt
      FROM oauth_tokens
      WHERE client_id = ? AND revoked_at IS NULL AND expires_at > ?
    `);
    return rows.map((row) => {
      const cntRow = countStmt.get(row.client_id, now) as { cnt: number };
      return {
        ...this.mapClient(row),
        activeFamilies: Number(cntRow?.cnt ?? 0),
      };
    });
  }

  revokeClient(clientId: string): string[] {
    const now = Date.now();
    const families = this.db
      .prepare(
        "SELECT DISTINCT family_id FROM oauth_tokens WHERE client_id = ? AND revoked_at IS NULL"
      )
      .all(clientId) as unknown as Array<{ family_id: string }>;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("UPDATE oauth_clients SET revoked_at = ? WHERE client_id = ?")
        .run(now, clientId);
      this.db
        .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL")
        .run(now, clientId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.audit("revoke_client", clientId, null, { families: families.length });
    return families.map((f) => f.family_id);
  }

  issueTokenPair(params: {
    clientId: string;
    resource: string;
    scope: string;
    accessTokenTtlSec: number;
    refreshTokenTtlSec: number;
    familyId?: string;
  }): IssuedTokenPair {
    const now = Date.now();
    const familyId = params.familyId ?? crypto.randomUUID();
    const accessToken = generateOpaqueToken("gu_at_", 32);
    const refreshToken = generateOpaqueToken("gu_rt_", 32);

    const insertStmt = this.db.prepare(`
      INSERT INTO oauth_tokens (
        token_hash, token_type, family_id, client_id, resource, scope,
        issued_at, family_created_at, expires_at, consumed_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
    `);

    this.db.exec("BEGIN");
    try {
      insertStmt.run(
        sha256Hex(accessToken),
        "access",
        familyId,
        params.clientId,
        params.resource,
        params.scope,
        now,
        now,
        now + params.accessTokenTtlSec * 1000
      );
      insertStmt.run(
        sha256Hex(refreshToken),
        "refresh",
        familyId,
        params.clientId,
        params.resource,
        params.scope,
        now,
        now,
        now + params.refreshTokenTtlSec * 1000
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return {
      accessToken,
      refreshToken,
      familyId,
      expiresIn: params.accessTokenTtlSec,
      scope: params.scope,
    };
  }

  verifyAccessToken(rawToken: string, expectedResource: string): OAuthTokenRecord | null {
    const hash = sha256Hex(rawToken);
    const row = this.db
      .prepare(`
        SELECT t.*
        FROM oauth_tokens t
        JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.token_hash = ?
          AND t.token_type = 'access'
          AND t.revoked_at IS NULL
          AND c.revoked_at IS NULL
      `)
      .get(hash) as unknown as RawTokenRow | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) return null;
    if (row.resource !== expectedResource) return null;
    return this.mapToken(row);
  }

  rotateRefreshToken(params: {
    rawRefreshToken: string;
    clientId: string;
    expectedResource?: string;
    accessTokenTtlSec: number;
    refreshTokenTtlSec: number;
    maxRefreshFamilyTtlSec?: number;
  }): RotateResult {
    const hash = sha256Hex(params.rawRefreshToken);
    const now = Date.now();
    let auditEvent: { type: string; clientId: string; familyId: string; rotated: boolean } | null =
      null;
    let result: RotateResult;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(`
          SELECT t.*, c.token_endpoint_auth, c.client_secret_hash
          FROM oauth_tokens t
          JOIN oauth_clients c ON c.client_id = t.client_id
          WHERE t.token_hash = ? AND t.token_type = 'refresh' AND c.revoked_at IS NULL
        `)
        .get(hash) as unknown as
        | (RawTokenRow & {
            token_endpoint_auth: "none" | "client_secret_post" | "client_secret_basic";
            client_secret_hash: string | null;
          })
        | undefined;

      if (!row) {
        this.db.exec("COMMIT");
        return { ok: false, error: "Invalid refresh token" };
      }
      if (row.client_id !== params.clientId) {
        this.db.exec("COMMIT");
        return { ok: false, error: "Client mismatch for refresh token" };
      }
      if (params.expectedResource && row.resource !== params.expectedResource) {
        this.db.exec("COMMIT");
        return { ok: false, error: "Resource mismatch for refresh token" };
      }
      if (row.revoked_at !== null) {
        this.db.exec("COMMIT");
        return { ok: false, error: "Refresh token has been revoked" };
      }

      const isConfidential =
        row.token_endpoint_auth !== "none" && Boolean(row.client_secret_hash);

      // Never resurrect already-consumed tokens. Public clients trigger full-family revocation;
      // confidential clients reject legacy pre-upgrade rotated tokens without wiping the live family.
      if (row.consumed_at !== null) {
        if (!isConfidential) {
          this.db
            .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
            .run(now, row.family_id);
          this.db.exec("COMMIT");
          this.audit("reuse_detected", row.client_id, null, { familyId: row.family_id });
          return {
            ok: false,
            reuseDetected: true,
            familyId: row.family_id,
            error: "Refresh token reuse detected; session family revoked",
          };
        }
        this.db.exec("COMMIT");
        return { ok: false, error: "Refresh token already consumed" };
      }

      if (row.expires_at <= now) {
        this.db.exec("COMMIT");
        return { ok: false, error: "Refresh token expired" };
      }

      const familyCreatedAt = Number(row.family_created_at ?? row.issued_at);
      let refreshExpiresAt = now + params.refreshTokenTtlSec * 1000;
      let accessExpiresAt = now + params.accessTokenTtlSec * 1000;
      if (params.maxRefreshFamilyTtlSec && params.maxRefreshFamilyTtlSec > 0) {
        const familyDeadline = familyCreatedAt + params.maxRefreshFamilyTtlSec * 1000;
        if (now >= familyDeadline) {
          this.db
            .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
            .run(now, row.family_id);
          this.db.exec("COMMIT");
          return {
            ok: false,
            error: "Refresh token family lifetime exceeded; re-authorization required",
          };
        }
        refreshExpiresAt = Math.min(refreshExpiresAt, familyDeadline);
        accessExpiresAt = Math.min(accessExpiresAt, familyDeadline);
      }

      const accessToken = generateOpaqueToken("gu_at_", 32);
      const insertStmt = this.db.prepare(`
        INSERT INTO oauth_tokens (
          token_hash, token_type, family_id, client_id, resource, scope,
          issued_at, family_created_at, expires_at, consumed_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
      `);

      if (isConfidential) {
        // Confidential clients (RFC 6749 §6 / RFC 9700 §4.14.2) keep a stable refresh token
        // so distributed backend workers retrying or racing never trigger false reuse_detected.
        const updateRes = this.db
          .prepare(
            "UPDATE oauth_tokens SET expires_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL"
          )
          .run(refreshExpiresAt, hash);
        if (Number(updateRes.changes ?? 0) !== 1) {
          this.db.exec("ROLLBACK");
          return { ok: false, error: "Refresh token state changed concurrently" };
        }
        insertStmt.run(
          sha256Hex(accessToken),
          "access",
          row.family_id,
          row.client_id,
          row.resource,
          row.scope,
          now,
          familyCreatedAt,
          accessExpiresAt
        );
        this.db.exec("COMMIT");

        auditEvent = {
          type: "token_refresh",
          clientId: row.client_id,
          familyId: row.family_id,
          rotated: false,
        };
        result = {
          ok: true,
          familyId: row.family_id,
          pair: {
            accessToken,
            refreshToken: params.rawRefreshToken,
            familyId: row.family_id,
            expiresIn: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)),
            scope: row.scope,
          },
        };
      } else {
        const consumeRes = this.db
          .prepare(
            "UPDATE oauth_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL"
          )
          .run(now, hash);
        if (Number(consumeRes.changes ?? 0) !== 1) {
          this.db.exec("ROLLBACK");
          return { ok: false, error: "Refresh token state changed concurrently" };
        }

        const refreshToken = generateOpaqueToken("gu_rt_", 32);
        insertStmt.run(
          sha256Hex(accessToken),
          "access",
          row.family_id,
          row.client_id,
          row.resource,
          row.scope,
          now,
          familyCreatedAt,
          accessExpiresAt
        );
        insertStmt.run(
          sha256Hex(refreshToken),
          "refresh",
          row.family_id,
          row.client_id,
          row.resource,
          row.scope,
          now,
          familyCreatedAt,
          refreshExpiresAt
        );
        this.db.exec("COMMIT");

        auditEvent = {
          type: "token_refresh",
          clientId: row.client_id,
          familyId: row.family_id,
          rotated: true,
        };
        result = {
          ok: true,
          familyId: row.family_id,
          pair: {
            accessToken,
            refreshToken,
            familyId: row.family_id,
            expiresIn: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)),
            scope: row.scope,
          },
        };
      }
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    if (auditEvent) {
      this.audit(auditEvent.type, auditEvent.clientId, null, {
        familyId: auditEvent.familyId,
        rotated: auditEvent.rotated,
      });
    }
    return result;
  }

  revokeToken(rawToken: string, clientId: string): { revokedFamilyId?: string } {
    const hash = sha256Hex(rawToken);
    const now = Date.now();
    const row = this.db
      .prepare("SELECT token_type, family_id, client_id FROM oauth_tokens WHERE token_hash = ?")
      .get(hash) as unknown as
      | { token_type: "access" | "refresh"; family_id: string; client_id: string }
      | undefined;
    if (!row || row.client_id !== clientId) {
      return {};
    }
    if (row.token_type === "refresh") {
      this.revokeFamily(row.family_id);
      return { revokedFamilyId: row.family_id };
    }
    this.db
      .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .run(now, hash);
    return {};
  }

  revokeFamily(familyId: string): void {
    this.db
      .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
      .run(Date.now(), familyId);
  }

  revokeAll(keepClients = false): { revokedTokens: number; revokedClients: number } {
    const now = Date.now();
    let revokedTokens = 0;
    let revokedClients = 0;
    this.db.exec("BEGIN");
    try {
      const tokRes = this.db
        .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL")
        .run(now);
      revokedTokens = Number(tokRes.changes ?? 0);
      if (!keepClients) {
        const cliRes = this.db
          .prepare("UPDATE oauth_clients SET revoked_at = ? WHERE revoked_at IS NULL")
          .run(now);
        revokedClients = Number(cliRes.changes ?? 0);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.audit("revoke_all", null, null, { keepClients, revokedTokens, revokedClients });
    return { revokedTokens, revokedClients };
  }

  purgeExpired(): number {
    // Keep consumed/revoked refresh tokens for 24h after expiry to still catch delayed replays
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const res = this.db
      .prepare("DELETE FROM oauth_tokens WHERE expires_at < ?")
      .run(cutoff);
    return Number(res.changes ?? 0);
  }

  audit(
    eventType: string,
    clientId: string | null,
    remoteIp: string | null,
    detail?: Record<string, unknown>
  ): void {
    this.db
      .prepare(
        "INSERT INTO oauth_audit_log (ts, event_type, client_id, remote_ip, detail_json) VALUES (?, ?, ?, ?, ?)"
      )
      .run(Date.now(), eventType, clientId, remoteIp, detail ? JSON.stringify(detail) : null);
  }

  close(): void {
    this.db.close();
  }

  private mapClient(row: RawClientRow): OAuthClientRecord {
    return {
      clientId: row.client_id,
      clientSecretHash: row.client_secret_hash,
      clientName: row.client_name,
      redirectUris: JSON.parse(row.redirect_uris_json) as string[],
      tokenEndpointAuth: row.token_endpoint_auth,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    };
  }

  private mapToken(row: RawTokenRow): OAuthTokenRecord {
    return {
      tokenHash: row.token_hash,
      tokenType: row.token_type,
      familyId: row.family_id,
      clientId: row.client_id,
      resource: row.resource,
      scope: row.scope,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      consumedAt: row.consumed_at,
      revokedAt: row.revoked_at,
    };
  }
}
