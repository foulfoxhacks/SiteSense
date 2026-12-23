/**
 * OAuth 2.0 authorization code flow with PKCE (RFC 6749, RFC 7636), as Google documents it for web
 * server and installed apps. Endpoints are passed in, so tests can use a local mock server.
 */
import { createHash, randomBytes } from "node:crypto";

export interface OAuthEndpoints {
  authorize: string;
  token: string;
  revoke: string;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface TokenSet {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  refreshToken?: string;
  scope: string;
}

/** An error the authorization server reported (RFC 6749 section 5.2), or a transport failure. */
export class OAuthError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
  }
  /** The grant is gone (revoked, expired or never valid): only a new authorization helps. */
  get needsReconnect() {
    return this.code === "invalid_grant" || this.code === "unauthorized_client" || this.code === "invalid_client";
  }
}

/** A PKCE verifier (43 base64url characters from 32 random bytes) and its S256 challenge. */
export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

export function authorizationUrl(ep: OAuthEndpoints, p: { clientId: string; redirectUri: string; scope: string; state: string; challenge: string; extra?: Record<string, string> }) {
  const u = new URL(ep.authorize);
  const params: Record<string, string> = {
    client_id: p.clientId, redirect_uri: p.redirectUri, response_type: "code", scope: p.scope, state: p.state,
    code_challenge: p.challenge, code_challenge_method: "S256", ...p.extra,
  };
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

const TIMEOUT_MS = 15_000;

async function tokenRequest(ep: OAuthEndpoints, form: Record<string, string>): Promise<TokenSet> {
  let res: Response;
  try {
    res = await fetch(ep.token, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new OAuthError(`Could not reach the token endpoint: ${(e as Error).message}`, "network", 0);
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
  if (!res.ok) {
    const code = typeof body.error === "string" ? body.error : `http_${res.status}`;
    const desc = typeof body.error_description === "string" ? `: ${body.error_description}` : "";
    throw new OAuthError(`The authorization server refused the request (${code}${desc})`, code, res.status);
  }
  if (typeof body.access_token !== "string" || !body.access_token) throw new OAuthError("The token response has no access_token", "invalid_response", res.status);
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined,
    scope: typeof body.scope === "string" ? body.scope : "",
  };
}

export function exchangeCode(ep: OAuthEndpoints, c: OAuthClient, p: { code: string; verifier: string; redirectUri: string }) {
  return tokenRequest(ep, { grant_type: "authorization_code", code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri, client_id: c.clientId, client_secret: c.clientSecret });
}

export function refreshAccessToken(ep: OAuthEndpoints, c: OAuthClient, refreshToken: string) {
  return tokenRequest(ep, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: c.clientId, client_secret: c.clientSecret });
}

/** Revokes a token at the provider. Returns null on success, or what went wrong. */
export async function revokeToken(ep: OAuthEndpoints, token: string): Promise<string | null> {
  try {
    const res = await fetch(ep.revoke, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return null;
    // Google answers 400 invalid_token for a token that is already revoked or expired: nothing left to revoke.
    const body = await res.text();
    if (res.status === 400 && /invalid_token/.test(body)) return null;
    return `HTTP ${res.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}
