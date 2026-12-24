/**
 * SiteSense sign-in on Better Auth (https://better-auth.com), running inside SiteSense on its own
 * database. Methods: email and password (with optional TOTP two-factor and backup codes), passkeys,
 * and Google and GitHub for existing users; Cloudflare Turnstile protects the password endpoints.
 *
 * Rules that are SiteSense's, not Better Auth's defaults (docs/authentication.md):
 * - No self-registration: Better Auth never creates users here (sign-up is off, OAuth sign-up is off,
 *   and a user-create hook refuses anything that gets through). Users come from /setup, `sitesense init`
 *   and administrators (Members page, `sitesense users add`).
 * - Google/GitHub sign in only an existing user: the provider must report the email as verified, it must
 *   equal the user's email, and the user's own email must be verified in SiteSense (an email link, an
 *   administrator's confirmation, or an explicit link while signed in). Nobody is linked by name.
 * - A session is refused for disabled users and for users who belong to no workspace.
 * - Passwords use SiteSense's scrypt format (packages/core), so hashes from before Better Auth work.
 */
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { captcha, twoFactor } from "better-auth/plugins";
import { passkey } from "@better-auth/passkey";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { hashPassword, verifyPassword } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { and, eq } from "drizzle-orm";
import { isTurnstileTestSecret, TURNSTILE_ACTION, type AuthConfig } from "./config";
import { resetPasswordMail, verifyEmailMail, type AuthMailer } from "./mailer";
import { CLIENT_IP_HEADER } from "./client-ip";

const t = repo.schema;

/** Endpoints that need a Turnstile token in the x-captcha-response header when Turnstile is configured. */
export const CAPTCHA_ENDPOINTS = ["/sign-in/email", "/request-password-reset", "/send-verification-email", "/sign-up/email"];

export const SESSION_TTL_SECONDS = 7 * 24 * 3600;

export interface CreateAuthOptions {
  db: Db;
  config: AuthConfig;
  mailer?: AuthMailer;
  /** Extra plugins, for example nextCookies() in the web app (it must come last). */
  plugins?: BetterAuthPlugin[];
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

function sendInBackground(log: CreateAuthOptions["log"], p: Promise<unknown>) {
  // Not awaited: the response time of reset and verification requests must not reveal whether an
  // email was sent (that is, whether the account exists).
  void p.catch((e: Error) => log?.("auth.email.failed", { error: e.message }));
}

export function createAuth(o: CreateAuthOptions) {
  const { db, config } = o;
  const plugins: BetterAuthPlugin[] = [
    twoFactor({ issuer: "SiteSense", allowPasswordless: false }) as unknown as BetterAuthPlugin,
    passkey({
      rpID: config.rpID,
      rpName: config.rpName,
      origin: config.baseURL,
      // User verification (PIN, biometrics) is required, so a passkey is two factors in itself; that is
      // why TOTP is asked only after a password (docs/authentication.md, "Two-factor").
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    }) as unknown as BetterAuthPlugin,
  ];
  if (config.turnstile) {
    plugins.push(captcha({
      provider: "cloudflare-turnstile",
      secretKey: config.turnstile.secretKey,
      endpoints: CAPTCHA_ENDPOINTS,
      siteVerifyURLOverride: config.turnstile.verifyUrl,
      // Cloudflare's test keys report example.com as the host name and no action, so these two checks
      // apply to real keys only.
      allowedHostnames: isTurnstileTestSecret(config.turnstile.secretKey) ? undefined : [config.rpID],
      expectedAction: isTurnstileTestSecret(config.turnstile.secretKey) ? undefined : TURNSTILE_ACTION,
    }) as unknown as BetterAuthPlugin);
  }
  plugins.push(...(o.plugins ?? []));

  const socialProviders: Record<string, unknown> = {};
  if (config.google) socialProviders.google = { ...config.google, disableSignUp: true, disableImplicitSignUp: true, prompt: "select_account" };
  if (config.github) socialProviders.github = { ...config.github, disableSignUp: true, disableImplicitSignUp: true };

  const audit = (actorId: string, action: string, data?: Record<string, unknown>) =>
    repo.audit(db, { actorKind: "user", actorId, action, data }).catch((e: Error) => o.log?.("auth.audit.failed", { error: e.message }));

  return betterAuth({
    appName: "SiteSense",
    baseURL: config.baseURL,
    basePath: "/api/auth",
    secret: config.secret,
    trustedOrigins: [config.baseURL],
    database: drizzleAdapter(db, {
      provider: "pg",
      // Off: SiteSense's hooks below read and write through `db`, outside Better Auth's transaction. On the
      // embedded database (PGlite, one connection) a query outside an open transaction waits for it to end,
      // which would deadlock. Each Better Auth write is a single statement; multi-step flows (password
      // reset, then revoking sessions) run step by step, and the steps are safe to repeat.
      transaction: false,
      schema: { user: t.users, session: t.authSessions, account: t.authAccounts, verification: t.authVerifications, twoFactor: t.authTwoFactors, passkey: t.authPasskeys },
    }),
    advanced: {
      database: { generateId: "uuid" },
      cookiePrefix: "sitesense",
      // The only address header Better Auth reads; the request handler (handler.ts) sets it from
      // SiteSense's own rule and drops any value the client sent.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    // SiteSense's database-backed limits apply instead (handler.ts): they hold across web replicas.
    rateLimit: { enabled: false },
    session: { expiresIn: SESSION_TTL_SECONDS, updateAge: 24 * 3600 },
    user: { changeEmail: { enabled: false }, deleteUser: { enabled: false } },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 10,
      maxPasswordLength: 256,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 3600,
      password: {
        hash: async (password) => hashPassword(password),
        verify: async ({ hash, password }) => verifyPassword(password, hash),
      },
      sendResetPassword: o.mailer
        ? async ({ user, url }) => sendInBackground(o.log, o.mailer!.send(user, resetPasswordMail(url)))
        : undefined,
      onPasswordReset: async ({ user }) => {
        // The reset link reached this address, which proves the user controls it.
        await db.update(t.users).set({ emailVerified: true, updatedAt: new Date() }).where(eq(t.users.id, user.id));
        await audit(user.id, "auth.password.reset", { via: "email link" });
      },
    },
    emailVerification: {
      sendVerificationEmail: o.mailer
        ? async ({ user, url }) => sendInBackground(o.log, o.mailer!.send(user, verifyEmailMail(url)))
        : undefined,
      autoSignInAfterVerification: true,
      expiresIn: 3600,
    },
    socialProviders,
    account: {
      accountLinking: { enabled: true, trustedProviders: [], allowDifferentEmails: false, updateUserInfoOnLink: false },
    },
    databaseHooks: {
      user: {
        create: {
          // Third line of defence for "no self-registration" (after disableSignUp on email and OAuth).
          before: async () => {
            o.log?.("auth.user-create.refused");
            return false;
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const [u] = await db.select({ disabled: t.users.disabled }).from(t.users).where(eq(t.users.id, String(session.userId)));
            if (!u || u.disabled) return false;
            const [m] = await db.select({ id: t.memberships.id }).from(t.memberships).where(eq(t.memberships.userId, String(session.userId))).limit(1);
            return m ? undefined : false;
          },
          after: async (session, ctx) => {
            await audit(String(session.userId), "auth.login", { ip: session.ipAddress ?? null, method: ctx?.path ?? "server" });
          },
        },
      },
      account: {
        create: {
          after: async (account) => {
            if (account.providerId !== "google" && account.providerId !== "github") return;
            // Linking succeeds only when the provider reported this exact email as verified, which
            // proves the user controls it (Better Auth marks this itself on implicit linking only).
            await db.update(t.users).set({ emailVerified: true, updatedAt: new Date() })
              .where(and(eq(t.users.id, String(account.userId)), eq(t.users.emailVerified, false)));
            await audit(String(account.userId), "auth.account.link", { provider: account.providerId });
          },
        },
      },
    },
    plugins,
    logger: { level: "warn" },
  });
}

export type Auth = ReturnType<typeof createAuth>;
