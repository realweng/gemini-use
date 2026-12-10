export type PairingState = "CLOSED" | "OPEN" | "LOCKED_OUT";

export interface OAuthClientRecord {
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuth: "none" | "client_secret_post" | "client_secret_basic";
  createdAt: number;
  revokedAt: number | null;
}

export interface OAuthTokenRecord {
  tokenHash: string;
  tokenType: "access" | "refresh";
  familyId: string;
  clientId: string;
  resource: string;
  scope: string;
  issuedAt: number;
  expiresAt: number;
  consumedAt: number | null;
  revokedAt: number | null;
}

export interface PendingAuthRequest {
  id: string;
  csrfTokenHash: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope: string;
  resource: string;
  expiresAt: number;
}

export interface AuthorizationCodeRecord {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  expiresAt: number;
  consumed: boolean;
  issuedFamilyId?: string;
}

export interface AccessTokenVerification {
  valid: boolean;
  clientId?: string;
  familyId?: string;
  scope?: string;
  error?: "invalid_token" | "insufficient_scope";
  errorDescription?: string;
}

export interface OAuthProviderOptions {
  publicUrl: string;
  stateDir: string;
  allowedRedirectUris?: string[];
  preconfiguredClientId?: string;
  preconfiguredClientSecret?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  maxRefreshFamilyTtlSec?: number;
  maxPasscodeAttempts?: number;
  lockoutDurationSec?: number;
  defaultPairingTtlSec?: number;
  onFamilyRevoked?: (familyId: string) => void;
  onAllRevoked?: () => void;
}

export interface RemoteSavedConfig {
  publicUrl: string;
  host: string;
  port: number;
  funnelPort?: number;
  mode: "tailscale" | "custom";
  tailscaleBin?: string;
  updatedAt: string;
}

export interface PairingWindowSnapshot {
  state: PairingState;
  expiresAt: number | null;
  lockoutUntil: number | null;
  failedAttempts: number;
  registrationsUsed: number;
}
