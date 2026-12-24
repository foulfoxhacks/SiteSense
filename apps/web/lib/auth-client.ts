"use client";
import { createAuthClient } from "better-auth/client";
import { twoFactorClient } from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";

/** Browser client for /api/auth/* (same origin). */
export const authClient = createAuthClient({
  plugins: [twoFactorClient(), passkeyClient()],
});

/** A readable message for a failed sign-in call. */
export function authError(e: { message?: string; status?: number; code?: string } | null | undefined, fallback = "That did not work. Try again."): string {
  if (!e) return fallback;
  if (e.status === 429) return e.message || "Too many attempts. Try again later.";
  if (e.code === "INVALID_EMAIL_OR_PASSWORD") return "Email or password is incorrect.";
  if (e.code === "MISSING_RESPONSE" || e.code === "VERIFICATION_FAILED") return "The human check did not pass. Complete it and try again.";
  return e.message || fallback;
}

/** Messages for ?error= on the login page after a Google or GitHub sign-in that did not work. */
export function oauthErrorMessage(code: string | null): string | null {
  if (!code) return null;
  if (/signup_disabled|account_not_linked|unable_to_link|email_doesn/i.test(code)) {
    return "No SiteSense account could be matched to that sign-in. Google and GitHub work only for existing members whose verified email address matches, after the address is confirmed in SiteSense. Ask an administrator, or sign in another way and link the account under Account security.";
  }
  return "Sign-in with that provider did not work. Try again or use another method.";
}
