/**
 * Mastodon, the first social provider for PublishPilot. A connection is one account on one instance,
 * with an access token the user creates in the instance's Preferences → Development (scopes
 * `write:statuses` and `read:accounts` or `profile`). The token is AES-256-GCM encrypted.
 *
 * SiteSense posts only through PublishPilot, only after a recorded human approval
 * (packages/autopilot/src/publish.ts). This module has no other posting path.
 *
 * Documented behaviour this follows (docs.joinmastodon.org, checked 2026-12-23):
 * - `POST /api/v1/statuses` (form data: status, visibility public|unlisted|private|direct, language),
 *   Bearer token with `write:statuses`. `Idempotency-Key` prevents duplicate posts and is kept for up
 *   to 1 hour. Returns a Status (`id`, `uri`, nullable `url`). 401 invalid token, 422 validation failed.
 * - `GET /api/v1/accounts/verify_credentials` (`read:accounts` or `profile`): 401 bad token, 403
 *   account disabled or pending, 422 token without a user.
 * - `GET /api/v2/instance` (public): `configuration.statuses.max_characters`,
 *   `configuration.statuses.characters_reserved_per_url`.
 * - Rate limits: `X-RateLimit-Limit`, `-Remaining`, `-Reset` (a timestamp); default 300 calls per 5
 *   minutes per account. The status code when exceeded is not stated; servers answer 429.
 *
 * The instance address is chosen by the user, so every request is SSRF-checked and redirects are not
 * followed (the token would go with them).
 */
import { privateNetworkAllowed, safeFetch, UnsafeUrlError } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { ConnectionSummary, IntegrationProvider, ProviderContext } from "../contract";

export const MASTODON_PROVIDER = "mastodon";
import { type MastodonVisibility } from "./mastodon-text";
export * from "./mastodon-text";
const TOKEN_RE = /^[A-Za-z0-9_-]{20,200}$/;

export class MastodonError extends Error {
  constructor(message: string, readonly status: number | null, readonly kind: "auth" | "invalid" | "rate-limited" | "server" | "network" | "unsafe", readonly retryAfterMs: number | null = null) { super(message); }
  /** Retrying cannot help: the instance refused the token or the post. */
  get permanent() { return this.kind === "auth" || this.kind === "invalid" || this.kind === "unsafe"; }
}

export interface MastodonTarget { instance: string; allowPrivateNetwork: boolean }

/** Normalizes user input to an instance origin. Throws MastodonError("invalid") for anything else. */
export function mastodonOrigin(input: string, allowPrivateNetwork: boolean) {
  let s = input.trim();
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { throw new MastodonError("Enter the instance address, such as mastodon.social.", null, "invalid"); }
  if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) throw new MastodonError("Enter only the instance address, such as mastodon.social.", null, "invalid");
  // http only for an instance on a private network, which the operator must allow for the whole server.
  if (u.protocol !== "https:" && !(privateNetworkAllowed({ allowPrivateNetwork }) && u.protocol === "http:")) throw new MastodonError("The instance must use https.", null, "invalid");
  return u.origin;
}

async function call<T>(t: MastodonTarget, token: string | null, method: "GET" | "POST", path: string, body?: URLSearchParams, extra: Record<string, string> = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "SiteSense", ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers["content-type"] = "application/x-www-form-urlencoded";
  let res: Response;
  try {
    if (t.instance.startsWith("http:") && !privateNetworkAllowed(t)) throw new UnsafeUrlError("http is only allowed for a private-network instance, which this server does not allow (SITESENSE_ALLOW_PRIVATE_NETWORK)", t.instance);
    const r = await safeFetch(`${t.instance}${path}`, { method, headers, body: body?.toString(), maxRedirects: 0, allowPrivateNetwork: t.allowPrivateNetwork, timeoutMs: 20_000 });
    res = r.response;
  } catch (e) {
    if (e instanceof UnsafeUrlError) throw new MastodonError(`The instance address is not allowed: ${e.message}`, null, "unsafe");
    throw new MastodonError(`Could not reach the instance: ${(e as Error).message}`, null, "network");
  }
  if (res.status >= 300 && res.status < 400) { await res.body?.cancel(); throw new MastodonError(`The instance answered with a redirect (${res.status}); SiteSense does not follow it with your token.`, res.status, "invalid"); }
  const json = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (res.ok && json) return json;
  const msg = `The instance answered ${res.status}${json?.error ? `: ${String(json.error).slice(0, 300)}` : ""}`;
  if (res.status === 429) {
    const reset = Date.parse(res.headers.get("x-ratelimit-reset") ?? "");
    throw new MastodonError(msg, 429, "rate-limited", Number.isFinite(reset) ? Math.max(1000, reset - Date.now()) : 60_000);
  }
  if (res.status === 401 || res.status === 403) throw new MastodonError(msg, res.status, "auth");
  if (res.status >= 400 && res.status < 500 && res.status !== 408) throw new MastodonError(msg, res.status, "invalid");
  throw new MastodonError(msg, res.status, "server");
}

export interface MastodonAccount { id: string; acct: string; url: string }
export async function mastodonVerify(t: MastodonTarget, token: string) {
  const a = await call<{ id: string; username: string; acct: string; url: string }>(t, token, "GET", "/api/v1/accounts/verify_credentials");
  return { id: String(a.id), acct: a.acct || a.username, url: a.url } satisfies MastodonAccount;
}
export async function mastodonLimits(t: MastodonTarget) {
  const i = await call<{ configuration?: { statuses?: { max_characters?: number; characters_reserved_per_url?: number } } }>(t, null, "GET", "/api/v2/instance");
  const s = i.configuration?.statuses ?? {};
  return { maxCharacters: Number.isInteger(s.max_characters) && s.max_characters! > 0 ? s.max_characters! : 500, charactersPerUrl: Number.isInteger(s.characters_reserved_per_url) ? s.characters_reserved_per_url! : 23 };
}


/** Posts one status. `idempotencyKey` makes a retry within the instance's hour return the first post instead of a second one. */
export async function mastodonPost(t: MastodonTarget, token: string, p: { text: string; visibility: MastodonVisibility; language?: string | null; idempotencyKey: string }) {
  const body = new URLSearchParams({ status: p.text, visibility: p.visibility });
  if (p.language) body.set("language", p.language);
  const s = await call<{ id: string; uri: string; url: string | null }>(t, token, "POST", "/api/v1/statuses", body, { "idempotency-key": p.idempotencyKey });
  return { id: String(s.id), url: s.url ?? s.uri };
}

export interface MastodonSettings { instance: string; allowPrivateNetwork: boolean; acct: string; accountUrl: string; maxCharacters: number; charactersPerUrl: number }
export function mastodonSettings(config: Record<string, unknown>): MastodonSettings {
  return {
    instance: String(config.instance ?? ""), allowPrivateNetwork: config.allowPrivateNetwork === true, acct: String(config.acct ?? ""), accountUrl: String(config.accountUrl ?? ""),
    maxCharacters: Number(config.maxCharacters) || 500, charactersPerUrl: Number(config.charactersPerUrl) || 23,
  };
}

export interface MastodonConfig extends MastodonSettings { label: string; token: string }
type Row = Awaited<ReturnType<typeof repo.listIntegrations>>[number];

async function findRow(ctx: ProviderContext, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, MASTODON_PROVIDER)).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}
function summary(r: Row): ConnectionSummary {
  const s = mastodonSettings(r.config);
  return { id: r.id, providerId: MASTODON_PROVIDER, label: r.label, state: (r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error"), facts: [`@${s.acct} on ${s.instance}`, `${s.maxCharacters} characters per post`], createdAt: r.createdAt };
}

export const mastodonProvider: IntegrationProvider<MastodonConfig> = {
  kind: "available",
  id: MASTODON_PROVIDER,
  name: "Mastodon",
  category: "social",
  description: "Publishes posts that a person approved in PublishPilot to one Mastodon account. Nothing is posted without a recorded approval. Built and tested against a local copy of the documented Mastodon API; blocked on credentials: not yet verified against a real instance.",
  auth: "api-key",
  capabilities: ["social.publish"],
  managePath: "/app/publish",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "instance", label: "Instance", type: "text", required: true, help: "For example mastodon.social." },
    { key: "token", label: "Access token", type: "secret", required: true, help: "Preferences, Development, New application, with scopes write:statuses and read:accounts." },
    { key: "allowPrivateNetwork", label: "Allow private network", type: "boolean", help: "Only for an instance on your own network." },
  ],
  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const allowPrivateNetwork = input.allowPrivateNetwork === true || input.allowPrivateNetwork === "on" || input.allowPrivateNetwork === "true";
    let instance = "";
    try { instance = mastodonOrigin(String(input.instance ?? ""), allowPrivateNetwork); } catch (e) { errors.instance = (e as Error).message; }
    const token = String(input.token ?? "").trim();
    if (!TOKEN_RE.test(token)) errors.token = "Paste the application's access token.";
    if (Object.keys(errors).length) return { ok: false, errors };
    const t = { instance, allowPrivateNetwork };
    try {
      const acct = await mastodonVerify(t, token);
      const limits = await mastodonLimits(t);
      const label = String(input.label ?? "").trim().slice(0, 120) || `@${acct.acct} on ${new URL(instance).host}`;
      return { ok: true, config: { label, token, instance, allowPrivateNetwork, acct: acct.acct, accountUrl: acct.url, ...limits } };
    } catch (e) {
      const m = e as MastodonError;
      return { ok: false, errors: m.kind === "auth" ? { token: `The instance did not accept the token: ${m.message}` } : { instance: m.message } };
    }
  },
  async connect(ctx, c) {
    const { label, token, ...config } = c;
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: MASTODON_PROVIDER, label, config: { ...config }, secret: token, capabilities: { "social.publish": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: summary(row) };
  },
  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, MASTODON_PROVIDER)).filter((r) => r.status !== "revoked").map(summary);
  },
  /** Reads the account and instance limits. Never posts. */
  async health(ctx, id) {
    const r = await findRow(ctx, id);
    if (!r) return null;
    if (r.status === "disabled") return { ok: false, state: "unknown", detail: "Turned off; nothing is published." };
    const token = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!token) return { ok: false, state: "failing", detail: "The stored token is missing. Remove this connection and add it again." };
    const s = mastodonSettings(r.config);
    try {
      const a = await mastodonVerify(s, token);
      const limits = await mastodonLimits(s);
      await repo.updateIntegrationConfig(ctx.db, ctx.workspaceId, id, { acct: a.acct, accountUrl: a.url, ...limits });
      if (r.status === "error") await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "connected", null);
      return { ok: true, state: "healthy", detail: `Signed in as @${a.acct}; posts up to ${limits.maxCharacters} characters. Nothing was posted.` };
    } catch (e) {
      const m = e as MastodonError;
      if (m.kind === "auth") {
        await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "error", m.message);
        return { ok: false, state: "failing", detail: `The instance did not accept the token: ${m.message}` };
      }
      return { ok: false, state: m.kind === "unsafe" ? "failing" : "degraded", detail: m.message };
    }
  },
  async setEnabled(ctx, id, enabled) {
    if (!(await findRow(ctx, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },
  /** Erases the token. Revoke the application in the instance's settings too. */
  async revoke(ctx, id) { return repo.revokeIntegration(ctx.db, ctx.workspaceId, id); },
};
