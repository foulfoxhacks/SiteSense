import "server-only";
import * as repo from "@sitesense/database";
import { AUTH_LIMITS, clientAddress } from "@sitesense/auth";
import { db } from "./db";

/**
 * Rate limits shared by every web replica: fixed windows counted in the database
 * (repo.rateLimitHit), so running several web processes does not multiply the limits.
 */
export const LIMITS = {
  /** Sign-in attempts per client address and email (enforced in @sitesense/auth's handler). */
  login: AUTH_LIMITS.login,
  /** Requests per valid API key. */
  apiKey: { limit: 120, windowMs: 60_000 },
  /** Sign-in attempts per email from all addresses (addresses can be forged without a reverse proxy). */
  loginPerEmail: AUTH_LIMITS.loginPerEmail,
  /** Requests with an unknown or revoked API key, per client address. */
  invalidApiKey: { limit: 30, windowMs: 10 * 60_000 },
  /** Requests with an unknown or revoked API key from all addresses together. */
  invalidApiKeyGlobal: { limit: 1000, windowMs: 10 * 60_000 },
} as const;

/** Counts one hit. Old counters are pruned now and then so the table stays small. */
export async function rateLimit(key: string, limit: number, windowMs: number): Promise<{ ok: boolean; retryAfterSec: number }> {
  const d = await db();
  const r = await repo.rateLimitHit(d, key, limit, windowMs);
  if (Math.random() < 0.01) void repo.pruneRateLimits(d).catch(() => undefined);
  return { ok: r.ok, retryAfterSec: r.retryAfterSec };
}

/** True when `key` has already used up `limit` in its window (does not count a hit). */
export async function rateLimited(key: string, limit: number): Promise<{ limited: boolean; retryAfterSec: number }> {
  const r = await repo.rateLimitExceeded(await db(), key, limit);
  return { limited: r.exceeded, retryAfterSec: r.retryAfterSec };
}

/**
 * The client address for rate limiting: the last X-Forwarded-For entry (the one your reverse proxy
 * added; earlier entries are set by the client and can be forged), else X-Real-IP, else "unknown".
 * Next.js fills X-Forwarded-For with the socket address only when the request has none, so without
 * a reverse proxy a client can choose its address. The limits that do not depend on the address
 * (per email, global) cover that case.
 */
export function clientIp(headers: Headers): string {
  // One rule for the whole app, sign-in included (Better Auth gets the same value from @sitesense/auth).
  return clientAddress(headers);
}
