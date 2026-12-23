/**
 * Google Search Console. A connection is one Google authorization (OAuth 2.0 authorization code flow
 * with PKCE, offline access, read-only scope) linked to one Search Console property and one SiteSense
 * website. Tokens live encrypted in the generic `integrations` store; access tokens are refreshed when
 * they expire. Data comes from the Search Analytics API (sync: packages/autopilot/src/gsc-ops.ts).
 *
 * It needs a Google OAuth client the operator creates (SITESENSE_GOOGLE_CLIENT_ID and
 * SITESENSE_GOOGLE_CLIENT_SECRET) and SITESENSE_PUBLIC_URL for the redirect address. This build was
 * verified against a local mock of Google's documented endpoints, not against Google.
 */
import * as repo from "@sitesense/database";
import type { ConnectionSummary, HealthResult, IntegrationProvider, ProviderContext, ValidationResult } from "../contract";
import { authorizationUrl, exchangeCode, OAuthError, pkcePair, refreshAccessToken, revokeToken, type OAuthClient, type OAuthEndpoints, type TokenSet } from "./oauth2";

export const GSC_PROVIDER = "google-search-console";
export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const GSC_CALLBACK_PATH = "/api/oauth/google-search-console/callback";

export interface GoogleEndpoints extends OAuthEndpoints {
  /** Search Console API base, without a trailing slash. */
  api: string;
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  api: "https://www.googleapis.com/webmasters/v3",
};

export interface SearchConsoleSetup {
  client: OAuthClient | null;
  redirectUri: string | null;
  endpoints: GoogleEndpoints;
  /** What is missing before anyone can connect, in plain words. Empty when ready. */
  missing: string[];
}

let testSetup: Omit<SearchConsoleSetup, "missing"> | null = null;

/** Tests only: use a local mock server instead of Google. Pass null to go back to the real configuration. */
export function configureSearchConsoleForTests(s: Omit<SearchConsoleSetup, "missing"> | null) {
  testSetup = s;
}

/** The operator's Google OAuth client and redirect address, from the environment. */
export function searchConsoleSetup(env: Record<string, string | undefined> = process.env): SearchConsoleSetup {
  if (testSetup) return { ...testSetup, missing: [] };
  const clientId = env.SITESENSE_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.SITESENSE_GOOGLE_CLIENT_SECRET?.trim();
  const publicUrl = env.SITESENSE_PUBLIC_URL?.trim().replace(/\/+$/, "");
  const missing: string[] = [];
  if (!clientId) missing.push("SITESENSE_GOOGLE_CLIENT_ID");
  if (!clientSecret) missing.push("SITESENSE_GOOGLE_CLIENT_SECRET");
  if (!publicUrl) missing.push("SITESENSE_PUBLIC_URL");
  return {
    client: clientId && clientSecret ? { clientId, clientSecret } : null,
    redirectUri: publicUrl ? `${publicUrl}${GSC_CALLBACK_PATH}` : null,
    endpoints: GOOGLE_ENDPOINTS,
    missing,
  };
}

function readySetup(): SearchConsoleSetup & { client: OAuthClient; redirectUri: string } {
  const s = searchConsoleSetup();
  if (!s.client || !s.redirectUri) throw new SearchConsoleError(`Search Console is built but cannot connect yet: set ${s.missing.join(", ")} (a Google OAuth client you create).`, "not-configured");
  return s as SearchConsoleSetup & { client: OAuthClient; redirectUri: string };
}

export class SearchConsoleError extends Error {
  constructor(message: string, readonly code: "not-configured" | "state" | "scope" | "no-refresh-token" | "reconnect" | "not-found" | "property" | "api", readonly retryable = false, readonly status = 0) {
    super(message);
  }
}

// ---- Stored credential ---------------------------------------------------------------------------

interface StoredTokens { refreshToken: string; accessToken: string; expiresAt: number; scope: string }

export interface SearchConsoleSettings {
  scope: string;
  siteUrl: string | null;
  permissionLevel: string | null;
  websiteId: string | null;
}

export function searchConsoleSettings(config: Record<string, unknown>): SearchConsoleSettings {
  return {
    scope: String(config.scope ?? ""),
    siteUrl: typeof config.siteUrl === "string" && config.siteUrl ? config.siteUrl : null,
    permissionLevel: typeof config.permissionLevel === "string" ? config.permissionLevel : null,
    websiteId: typeof config.websiteId === "string" && config.websiteId ? config.websiteId : null,
  };
}

async function connectionRow(ctx: ProviderContext, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, GSC_PROVIDER)).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}

/** A valid access token for a connection, refreshed and stored again when it is about to expire. */
export async function searchConsoleAccessToken(ctx: ProviderContext, connectionId: string): Promise<string> {
  const row = await connectionRow(ctx, connectionId);
  if (!row) throw new SearchConsoleError("Search Console connection not found", "not-found");
  const raw = await repo.integrationSecret(ctx.db, ctx.workspaceId, connectionId, ctx.secretKey);
  if (!raw) throw new SearchConsoleError("The stored Google authorization is missing. Connect Search Console again.", "reconnect");
  const tokens = JSON.parse(raw) as StoredTokens;
  if (tokens.accessToken && tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
  const setup = readySetup();
  let fresh: TokenSet;
  try {
    fresh = await refreshAccessToken(setup.endpoints, setup.client, tokens.refreshToken);
  } catch (e) {
    if (e instanceof OAuthError && e.needsReconnect) {
      const msg = `Google no longer accepts this connection's authorization (${e.code}). Connect Search Console again.`;
      await repo.recordIntegrationUse(ctx.db, ctx.workspaceId, connectionId, { ok: false, error: msg, status: "error" });
      throw new SearchConsoleError(msg, "reconnect");
    }
    throw new SearchConsoleError(`Refreshing the Google access token failed: ${(e as Error).message}`, "api", true);
  }
  const next: StoredTokens = { refreshToken: fresh.refreshToken ?? tokens.refreshToken, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt, scope: fresh.scope || tokens.scope };
  await repo.setIntegrationSecret(ctx.db, ctx.workspaceId, connectionId, JSON.stringify(next), ctx.secretKey);
  return next.accessToken;
}

// ---- Search Console API --------------------------------------------------------------------------

/** Google's JSON error: { error: { code, message, status, errors: [{ reason }] } }. */
async function apiFetch<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const { endpoints } = searchConsoleSetup();
  let res: Response;
  try {
    res = await fetch(`${endpoints.api}${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined, redirect: "error", signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new SearchConsoleError(`Could not reach the Search Console API: ${(e as Error).message}`, "api", true);
  }
  const text = await res.text();
  if (res.ok) return (text ? JSON.parse(text) : {}) as T;
  let reason = "";
  let message = text.slice(0, 200);
  try {
    const e = (JSON.parse(text) as { error?: { message?: string; status?: string; errors?: Array<{ reason?: string }> } }).error;
    reason = e?.errors?.[0]?.reason ?? e?.status ?? "";
    message = e?.message ?? message;
  } catch { /* not JSON */ }
  const quota = res.status === 429 || /rateLimitExceeded|quotaExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED/.test(reason);
  if (quota) throw new SearchConsoleError(`Search Console quota exceeded (HTTP ${res.status}${reason ? `, ${reason}` : ""}); retrying later.`, "api", true, res.status);
  if (res.status === 401) throw new SearchConsoleError("Google refused the access token (HTTP 401). Connect Search Console again if this repeats.", "api", true, 401);
  if (res.status === 403) throw new SearchConsoleError(`Google refused access (HTTP 403${reason ? `, ${reason}` : ""}): ${message}`, "property", false, 403);
  throw new SearchConsoleError(`Search Console API error (HTTP ${res.status}): ${message}`, "api", res.status >= 500, res.status);
}

export interface SiteEntry { siteUrl: string; permissionLevel: string }

/** Properties the Google account can see (sites.list). */
export async function listSearchConsoleSites(token: string): Promise<SiteEntry[]> {
  const r = await apiFetch<{ siteEntry?: SiteEntry[] }>(token, "/sites");
  return (r.siteEntry ?? []).filter((s) => typeof s.siteUrl === "string").map((s) => ({ siteUrl: s.siteUrl, permissionLevel: String(s.permissionLevel ?? "") }));
}

export interface AnalyticsRow { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }

export interface AnalyticsQuery {
  startDate: string;
  endDate: string;
  dimensions: Array<"date" | "query" | "page" | "country" | "device" | "searchAppearance">;
  type?: "web";
  rowLimit: number;
  startRow: number;
  dataState?: "final" | "all";
}

/** searchAnalytics.query for one property. */
export async function querySearchAnalytics(token: string, siteUrl: string, q: AnalyticsQuery): Promise<AnalyticsRow[]> {
  const r = await apiFetch<{ rows?: AnalyticsRow[] }>(token, `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, { method: "POST", body: { type: "web", dataState: "final", ...q } });
  return r.rows ?? [];
}

/** A usable permission: owners and full or restricted users can read Search Analytics. */
export const readablePermission = (level: string) => ["siteOwner", "siteFullUser", "siteRestrictedUser"].includes(level);

// ---- Authorization round trip ----------------------------------------------------------------------

/** Starts a connection: records the PKCE verifier and returns Google's consent URL to redirect to. */
export async function startSearchConsoleAuthorization(ctx: ProviderContext, opts: { websiteId?: string } = {}) {
  if (!ctx.actorId) throw new SearchConsoleError("Only a signed-in person can connect Search Console", "state");
  const setup = readySetup();
  const { verifier, challenge } = pkcePair();
  const state = await repo.createOAuthState(ctx.db, ctx.workspaceId, { userId: ctx.actorId, provider: GSC_PROVIDER, verifier, redirectUri: setup.redirectUri, context: opts.websiteId ? { websiteId: opts.websiteId } : {} }, ctx.secretKey);
  return authorizationUrl(setup.endpoints, {
    clientId: setup.client.clientId, redirectUri: setup.redirectUri, scope: GSC_SCOPE, state, challenge,
    // offline + consent: Google returns a refresh token, so syncs can run without the person present.
    extra: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
  });
}

/**
 * Chooses the property a connection reads and the website its data belongs to. The property must be
 * one Google lists for this account with read permission.
 */
export async function selectSearchConsoleProperty(ctx: ProviderContext, connectionId: string, siteUrl: string, websiteId: string) {
  const row = await connectionRow(ctx, connectionId);
  if (!row) throw new SearchConsoleError("Search Console connection not found", "not-found");
  const site = await repo.getWebsite(ctx.db, ctx.workspaceId, websiteId);
  if (!site) throw new SearchConsoleError("Choose one of this workspace's websites", "not-found");
  const sites = await listSearchConsoleSites(await searchConsoleAccessToken(ctx, connectionId));
  const entry = sites.find((s) => s.siteUrl === siteUrl);
  if (!entry) throw new SearchConsoleError("This Google account has no Search Console property with that address", "property");
  if (!readablePermission(entry.permissionLevel)) throw new SearchConsoleError(`The account's permission on ${siteUrl} is ${entry.permissionLevel || "unknown"}; it needs to be an owner or a user of the verified property`, "property");
  await repo.updateIntegrationConfig(ctx.db, ctx.workspaceId, connectionId, { siteUrl, permissionLevel: entry.permissionLevel, websiteId }, `Search Console: ${siteUrl}`);
  await repo.audit(ctx.db, { workspaceId: ctx.workspaceId, actorKind: ctx.actorId ? "user" : "system", actorId: ctx.actorId ?? "system", action: "integration.configure", target: connectionId, data: { provider: GSC_PROVIDER, siteUrl, websiteId } });
  return entry;
}

// ---- Provider ------------------------------------------------------------------------------------

export interface SearchConsoleConfig {
  label: string;
  tokens: StoredTokens;
  websiteId: string | null;
}

type Row = Awaited<ReturnType<typeof repo.listIntegrations>>[number];

function summary(r: Row): ConnectionSummary {
  const c = searchConsoleSettings(r.config);
  const facts = [c.siteUrl ? `property: ${c.siteUrl} (${c.permissionLevel ?? "permission unknown"})` : "no property chosen yet", "access: read-only (webmasters.readonly)"];
  if (r.lastSuccessAt) facts.push(`last successful use ${r.lastSuccessAt.toISOString().slice(0, 16).replace("T", " ")} UTC`);
  if (r.lastError) facts.push(`last error: ${r.lastError}`);
  const state = r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error";
  return { id: r.id, providerId: GSC_PROVIDER, label: r.label, state, facts, createdAt: r.createdAt };
}

export const searchConsoleProvider: IntegrationProvider<SearchConsoleConfig> = {
  kind: "available",
  id: GSC_PROVIDER,
  name: "Google Search Console",
  category: "search-data",
  description: "Clicks, impressions, CTR and average position per page, query and day from the Search Analytics API (read-only). Built and tested against a local mock of Google's API; it needs a Google OAuth client before anyone can connect, and it has not been checked against Google itself.",
  auth: "oauth2",
  capabilities: ["search-data.read"],
  managePath: "/app/settings/search-console",
  configFields: [],

  /** Input is the authorization response: { code, state } from Google's redirect. */
  async validate(ctx, input): Promise<ValidationResult<SearchConsoleConfig>> {
    const code = String(input.code ?? "");
    const state = String(input.state ?? "");
    if (!code || !state || !ctx.actorId) return { ok: false, errors: { state: "The response from Google is incomplete. Start connecting again." } };
    const pending = await repo.consumeOAuthState(ctx.db, state, { userId: ctx.actorId, provider: GSC_PROVIDER }, ctx.secretKey);
    if (!pending || pending.workspaceId !== ctx.workspaceId) return { ok: false, errors: { state: "This sign-in link has expired or was already used. Start connecting again." } };
    const setup = readySetup();
    let t: TokenSet;
    try {
      t = await exchangeCode(setup.endpoints, setup.client, { code, verifier: pending.verifier, redirectUri: pending.redirectUri });
    } catch (e) {
      return { ok: false, errors: { code: `Google did not accept the authorization: ${(e as Error).message}` } };
    }
    if (!t.scope.split(/\s+/).some((s) => s === GSC_SCOPE || s === "https://www.googleapis.com/auth/webmasters")) {
      return { ok: false, errors: { scope: "Search Console access was not granted. Connect again and allow access to Search Console data." } };
    }
    if (!t.refreshToken) return { ok: false, errors: { refresh: "Google returned no refresh token, so SiteSense could not sync without you. Remove SiteSense at myaccount.google.com/permissions, then connect again." } };
    const websiteId = typeof pending.context.websiteId === "string" ? pending.context.websiteId : null;
    return { ok: true, config: { label: "Google Search Console", tokens: { refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt, scope: t.scope }, websiteId } };
  },

  async connect(ctx, c) {
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: GSC_PROVIDER, label: c.label, config: { scope: c.tokens.scope, siteUrl: null, permissionLevel: null, websiteId: c.websiteId },
      secret: JSON.stringify(c.tokens), capabilities: { "search-data.read": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: summary(row) };
  },

  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, GSC_PROVIDER)).filter((r) => r.status !== "revoked").map(summary);
  },

  async health(ctx, id): Promise<HealthResult | null> {
    const r = await connectionRow(ctx, id);
    if (!r) return null;
    if (r.status === "disabled") return { ok: false, state: "unknown", detail: "Turned off; nothing is synced." };
    const c = searchConsoleSettings(r.config);
    try {
      const sites = await listSearchConsoleSites(await searchConsoleAccessToken(ctx, id));
      if (!c.siteUrl) return { ok: false, state: "degraded", detail: `Google answered: the account can see ${sites.length} ${sites.length === 1 ? "property" : "properties"}. Choose one to sync.` };
      const entry = sites.find((s) => s.siteUrl === c.siteUrl);
      if (!entry) return { ok: false, state: "failing", detail: `Google answered, but the account no longer lists ${c.siteUrl}.` };
      if (!readablePermission(entry.permissionLevel)) return { ok: false, state: "failing", detail: `Google answered, but the permission on ${c.siteUrl} is ${entry.permissionLevel}.` };
      await repo.recordIntegrationUse(ctx.db, ctx.workspaceId, id, { ok: true });
      return { ok: true, state: "healthy", detail: `Google answered: ${c.siteUrl}, permission ${entry.permissionLevel}.` };
    } catch (e) {
      return { ok: false, state: "failing", detail: (e as Error).message };
    }
  },

  async setEnabled(ctx, id, enabled) {
    if (!(await connectionRow(ctx, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },

  /** Asks Google to revoke the grant, then erases the tokens whatever Google answered. */
  async revoke(ctx, id) {
    if (!(await connectionRow(ctx, id))) return false;
    const raw = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    let googleResult: string | null = "no stored token";
    if (raw) {
      const t = JSON.parse(raw) as StoredTokens;
      try {
        googleResult = await revokeToken(searchConsoleSetup().endpoints, t.refreshToken || t.accessToken);
      } catch (e) {
        googleResult = (e as Error).message;
      }
    }
    const ok = await repo.revokeIntegration(ctx.db, ctx.workspaceId, id);
    await repo.audit(ctx.db, { workspaceId: ctx.workspaceId, actorKind: ctx.actorId ? "user" : "system", actorId: ctx.actorId ?? "system", action: "integration.revoke-remote", target: id, data: { provider: GSC_PROVIDER, google: googleResult ?? "revoked" } });
    return ok;
  },
};
