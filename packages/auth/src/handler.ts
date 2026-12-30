/**
 * The HTTP entry point for /api/auth/*: sets the client address header from SiteSense's rule, applies
 * SiteSense's rate limits (counted in the database, so they hold across web replicas), then hands the
 * request to Better Auth.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import type { Auth } from "./auth";
import { clientAddress, CLIENT_IP_HEADER } from "./client-ip";

/** Windows and limits. login and loginPerEmail are the limits SiteSense's own sign-in form had. */
export const AUTH_LIMITS = {
  /** Password sign-in attempts per client address and email. */
  login: { limit: 8, windowMs: 15 * 60_000 },
  /** Password sign-in attempts per email from all addresses (addresses can be forged without a reverse proxy). */
  loginPerEmail: { limit: 30, windowMs: 15 * 60_000 },
  /** Two-factor code attempts per client address (Better Auth also locks the user's TOTP after repeated failures). */
  twoFactor: { limit: 10, windowMs: 15 * 60_000 },
  /** Reset and verification emails per client address, and per email address. */
  emailPerAddress: { limit: 5, windowMs: 15 * 60_000 },
  emailPerEmail: { limit: 3, windowMs: 60 * 60_000 },
  /** Other sign-in steps (passkey, Google, GitHub, reset with a token) per client address. */
  other: { limit: 60, windowMs: 15 * 60_000 },
} as const;

/**
 * emailOnly rules (one bucket per email address, shared by every client) are only checked before the
 * request and counted after it, and only when the request got past the captcha: otherwise anyone could
 * use up a person's sign-in or reset budget without solving Turnstile. Rules keyed by client address
 * are counted first, as before.
 */
type Rule = { key: (ip: string, email: string) => string; limit: number; windowMs: number; emailOnly: boolean };
const per = (name: string, l: { limit: number; windowMs: number }, withEmail = false, emailOnly = false): Rule => ({
  key: (ip, email) => (emailOnly ? `${name}:${email}` : withEmail ? `${name}:${ip}:${email}` : `${name}:${ip}`),
  ...l,
  emailOnly,
});

/** Error codes of Better Auth's captcha plugin: the request was stopped before reaching the endpoint. */
const CAPTCHA_CODES = new Set(["MISSING_RESPONSE", "VERIFICATION_FAILED", "UNKNOWN_ERROR"]);

async function stoppedByCaptcha(res: Response): Promise<boolean> {
  if (res.status !== 400 && res.status !== 403 && res.status !== 500) return false;
  try {
    const body = (await res.clone().json()) as { code?: unknown };
    return typeof body.code === "string" && CAPTCHA_CODES.has(body.code);
  } catch {
    return false;
  }
}

const RULES: Array<{ match: (path: string) => boolean; needsEmail: boolean; rules: Rule[] }> = [
  { match: (p) => p === "/sign-in/email", needsEmail: true, rules: [per("login", AUTH_LIMITS.login, true), per("login-email", AUTH_LIMITS.loginPerEmail, false, true)] },
  { match: (p) => p.startsWith("/two-factor/verify-"), needsEmail: false, rules: [per("2fa", AUTH_LIMITS.twoFactor)] },
  { match: (p) => p === "/request-password-reset" || p === "/send-verification-email", needsEmail: true, rules: [per("auth-email", AUTH_LIMITS.emailPerAddress), per("auth-email-to", AUTH_LIMITS.emailPerEmail, false, true)] },
  { match: (p) => p.startsWith("/sign-in/") || p.startsWith("/passkey/") || p.startsWith("/callback/") || p.startsWith("/reset-password") || p === "/verify-email", needsEmail: false, rules: [per("auth-other", AUTH_LIMITS.other)] },
];

function tooMany(retryAfterSec: number) {
  return new Response(JSON.stringify({ code: "TOO_MANY_REQUESTS", message: `Too many attempts. Try again in ${Math.max(1, Math.ceil(retryAfterSec / 60))} minutes.` }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(Math.max(1, Math.ceil(retryAfterSec))) },
  });
}

export async function handleAuthRequest(auth: Auth, db: Db, request: Request): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  const ip = clientAddress(request.headers);
  if (ip !== "unknown") headers.set(CLIENT_IP_HEADER, ip);
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/auth/, "") || "/";
  let body: ArrayBuffer | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") body = await request.arrayBuffer();
  const entry = RULES.find((r) => r.match(path));
  if (entry && (request.method === "POST" || path.startsWith("/callback/") || path === "/verify-email" || path.startsWith("/reset-password"))) {
    let email = "";
    if (entry.needsEmail && body?.byteLength) {
      try {
        email = String((JSON.parse(new TextDecoder().decode(body)) as { email?: unknown }).email ?? "").trim().toLowerCase().slice(0, 320);
      } catch { /* not JSON: Better Auth rejects it */ }
    }
    const afterCaptcha: Rule[] = [];
    for (const r of entry.rules) {
      if (r.emailOnly) {
        const over = await repo.rateLimitExceeded(db, r.key(ip, email), r.limit);
        if (over.exceeded) return tooMany(over.retryAfterSec);
        afterCaptcha.push(r);
        continue;
      }
      const res = await repo.rateLimitHit(db, r.key(ip, email), r.limit, r.windowMs);
      if (!res.ok) return tooMany(res.retryAfterSec);
    }
    if (Math.random() < 0.01) void repo.pruneRateLimits(db).catch(() => undefined);
    const res = await auth.handler(new Request(request.url, { method: request.method, headers, body, redirect: "manual" }));
    if (afterCaptcha.length && !(await stoppedByCaptcha(res))) {
      for (const r of afterCaptcha) await repo.rateLimitHit(db, r.key(ip, email), r.limit, r.windowMs);
    }
    return res;
  }
  return auth.handler(new Request(request.url, { method: request.method, headers, body, redirect: "manual" }));
}
