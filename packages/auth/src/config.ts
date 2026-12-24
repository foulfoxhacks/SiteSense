/**
 * Sign-in configuration from environment variables (docs/configuration.md, "Sign-in").
 * Each optional method (Google, GitHub, Turnstile, sign-in email) is off when its variables are unset,
 * and the login page shows only what is configured.
 */
import { createHmac } from "node:crypto";

export interface OAuthClient { clientId: string; clientSecret: string }

export interface AuthConfig {
  /** Public origin of SiteSense, for example https://sitesense.example.com (SITESENSE_PUBLIC_URL). */
  baseURL: string;
  /** Secret that signs session cookies and encrypts TOTP secrets and OAuth tokens. */
  secret: string;
  /** Where the secret came from: BETTER_AUTH_SECRET, or derived from SITESENSE_SECRET_KEY. */
  secretSource: "BETTER_AUTH_SECRET" | "derived";
  google?: OAuthClient;
  github?: OAuthClient;
  turnstile?: { siteKey: string; secretKey: string; verifyUrl?: string };
  /** WebAuthn relying party id: the host name of baseURL. */
  rpID: string;
  rpName: string;
}

/** Label for deriving the auth secret from SITESENSE_SECRET_KEY; changing it signs everyone out. */
const DERIVATION_LABEL = "sitesense/better-auth/v1";

/**
 * The auth secret when BETTER_AUTH_SECRET is unset: HMAC-SHA256 of a fixed label keyed with
 * SITESENSE_SECRET_KEY, so existing installs need no new variable. `sitesense secrets rotate` pins
 * BETTER_AUTH_SECRET to this value before changing SITESENSE_SECRET_KEY, so rotating the credential
 * key never signs people out or breaks their two-factor secrets.
 */
export function deriveAuthSecret(sitesenseSecretKey: string): string {
  if (!sitesenseSecretKey || sitesenseSecretKey.length < 32) throw new Error("SITESENSE_SECRET_KEY must be at least 32 characters");
  return createHmac("sha256", sitesenseSecretKey).update(DERIVATION_LABEL).digest("hex");
}

function pair(env: NodeJS.ProcessEnv, id: string, secret: string, label: string): OAuthClient | undefined {
  const clientId = env[id]?.trim();
  const clientSecret = env[secret]?.trim();
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) throw new Error(`${label} sign-in needs both ${id} and ${secret}`);
  return { clientId, clientSecret };
}

export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const raw = env.SITESENSE_PUBLIC_URL?.trim() || env.BETTER_AUTH_URL?.trim() || `http://localhost:${env.PORT ?? 3000}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`SITESENSE_PUBLIC_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("SITESENSE_PUBLIC_URL must start with https:// (or http:// for local use)");
  const explicit = env.BETTER_AUTH_SECRET?.trim();
  if (explicit && explicit.length < 32) throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  const secret = explicit || deriveAuthSecret(env.SITESENSE_SECRET_KEY ?? "");
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const turnstileSecret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!!siteKey !== !!turnstileSecret) throw new Error("Turnstile needs both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY");
  return {
    baseURL: url.origin,
    secret,
    secretSource: explicit ? "BETTER_AUTH_SECRET" : "derived",
    google: pair(env, "SITESENSE_GOOGLE_AUTH_CLIENT_ID", "SITESENSE_GOOGLE_AUTH_CLIENT_SECRET", "Google"),
    github: pair(env, "SITESENSE_GITHUB_AUTH_CLIENT_ID", "SITESENSE_GITHUB_AUTH_CLIENT_SECRET", "GitHub"),
    turnstile: siteKey && turnstileSecret ? { siteKey, secretKey: turnstileSecret, verifyUrl: env.SITESENSE_TURNSTILE_VERIFY_URL?.trim() || undefined } : undefined,
    rpID: url.hostname,
    rpName: "SiteSense",
  };
}

/**
 * The Turnstile action the sign-in widget sends (apps/web/components/turnstile.tsx); siteverify must report
 * it back. One widget serves the sign-in and password-reset pages.
 */
export const TURNSTILE_ACTION = "sitesense-login";

/** Cloudflare's published Turnstile test secrets (always pass, always fail, token already spent). */
export function isTurnstileTestSecret(secret: string): boolean {
  return /^[123]x0{31}AA$/.test(secret);
}
