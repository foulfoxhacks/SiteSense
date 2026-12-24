/**
 * Sign-in emails (password reset links, email verification and invitations) through SiteSense's
 * own SMTP sender, using the email connection of one of the user's workspaces (Settings > Email).
 * Without a connected email connection nothing is sent: the login page then says so and an
 * administrator resets passwords with `sitesense users reset-password`.
 */
import { decryptSecret, smtpSend, type SmtpSecurity } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";

export interface AuthMail { subject: string; text: string }

export interface AuthMailer {
  /** True when at least one email connection is connected, so sign-in emails can be sent. */
  configured(): Promise<boolean>;
  /** Sends to the user through an email connection of one of their workspaces. False when none exists. */
  send(user: { id: string; email: string }, mail: AuthMail): Promise<boolean>;
}

export function createSmtpMailer(db: Db, opts: { secretKey: string; tlsCa?: string; log?: (msg: string, data?: Record<string, unknown>) => void }): AuthMailer {
  return {
    configured: async () => !!(await repo.smtpConnectionForUser(db)),
    async send(user, mail) {
      const c = await repo.smtpConnectionForUser(db, user.id);
      if (!c) {
        opts.log?.("auth.email.no-connection", { userId: user.id });
        return false;
      }
      const cfg = c.config as { host: string; port: number; security: SmtpSecurity; username?: string; from: string; allowPrivateNetwork?: boolean };
      const password = c.credentialEnvelope ? decryptSecret(c.credentialEnvelope, opts.secretKey) : undefined;
      await smtpSend({
        host: cfg.host, port: cfg.port, security: cfg.security, username: cfg.username || undefined, password,
        allowPrivateNetwork: cfg.allowPrivateNetwork === true, tls: opts.tlsCa ? { ca: opts.tlsCa } : undefined,
      }, { from: cfg.from, fromName: "SiteSense", to: [user.email], subject: mail.subject, text: mail.text, headers: { "X-SiteSense-Event": "auth.email" } });
      return true;
    },
  };
}

export function resetPasswordMail(url: string): AuthMail {
  return {
    subject: "[SiteSense] Reset your password",
    text: [
      "Someone asked to reset the password of your SiteSense account.",
      "",
      `Choose a new password: ${url}`,
      "",
      "The link works once and expires in one hour. If you did not ask for this, ignore this email; your password stays the same.",
    ].join("\n"),
  };
}

export function verifyEmailMail(url: string): AuthMail {
  return {
    subject: "[SiteSense] Confirm your email address",
    text: [
      "Confirm the email address of your SiteSense account (an administrator may have just invited you).",
      "",
      `Confirm and sign in: ${url}`,
      "",
      "After confirming, you can sign in with Google or GitHub under this address (if your administrator turned them on), add a passkey, or set a password.",
      "The link expires in one hour. If you did not expect this, ignore this email.",
    ].join("\n"),
  };
}
