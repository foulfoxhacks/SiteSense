/**
 * Sign-in emails (password reset links, email verification and invitations) through ONE instance-level
 * SMTP sender that the operator configures in the environment:
 *
 *   SITESENSE_SMTP_URL   smtps://user:pass@host:465        implicit TLS
 *                        smtp://user:pass@host:587         STARTTLS (the default for smtp://)
 *                        smtp://127.0.0.1:25?security=none a local relay without TLS (no credentials)
 *   SITESENSE_SMTP_FROM  sender address (or ?from= in the URL)
 *
 * Never through a workspace's email connection (Settings > Notifications): workspace administrators
 * control those servers, and a reset link sent through one is readable by the administrators of any
 * workspace the user was added to. Without SITESENSE_SMTP_URL nothing is sent: the login page then says
 * so and an administrator resets passwords with `sitesense users reset-password`.
 */
import { isEmailAddress, smtpSend, type SmtpSecurity } from "@sitesense/core";

export interface AuthMail { subject: string; text: string }

export interface AuthMailer {
  /** True when the instance-level sender is configured, so sign-in emails can be sent. */
  configured(): Promise<boolean>;
  /** Sends to the user through the instance-level sender. False when it is not configured. */
  send(user: { id: string; email: string }, mail: AuthMail): Promise<boolean>;
}

export interface InstanceSmtp { host: string; port: number; security: SmtpSecurity; username?: string; password?: string; from: string }

/** Reads SITESENSE_SMTP_URL / SITESENSE_SMTP_FROM. Null when unset; throws when set but invalid. */
export function instanceSmtpFromEnv(env: NodeJS.ProcessEnv = process.env): InstanceSmtp | null {
  const raw = env.SITESENSE_SMTP_URL?.trim();
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("SITESENSE_SMTP_URL is not a valid URL (smtps://user:pass@host:465 or smtp://user:pass@host:587)");
  }
  if (u.protocol !== "smtp:" && u.protocol !== "smtps:") throw new Error("SITESENSE_SMTP_URL must start with smtp:// or smtps://");
  const param = u.searchParams.get("security");
  const security: SmtpSecurity = u.protocol === "smtps:" ? "tls" : param === "none" ? "none" : "starttls";
  if (param && param !== "none" && param !== "starttls" && param !== "tls") throw new Error("SITESENSE_SMTP_URL ?security= must be none, starttls or tls");
  const from = (env.SITESENSE_SMTP_FROM?.trim() || u.searchParams.get("from") || "").trim();
  if (!isEmailAddress(from)) throw new Error("Set SITESENSE_SMTP_FROM to the sender address for sign-in emails");
  const username = u.username ? decodeURIComponent(u.username) : undefined;
  const password = u.password ? decodeURIComponent(u.password) : undefined;
  if (security === "none" && (username || password)) throw new Error("SITESENSE_SMTP_URL sends credentials only over TLS: use smtps:// or STARTTLS");
  const port = u.port ? Number(u.port) : security === "tls" ? 465 : security === "starttls" ? 587 : 25;
  return { host: u.hostname.replace(/^\[|\]$/g, ""), port, security, username, password, from };
}

export function createSmtpMailer(opts: { env?: NodeJS.ProcessEnv; tlsCa?: string; log?: (msg: string, data?: Record<string, unknown>) => void } = {}): AuthMailer {
  const read = () => {
    try {
      return instanceSmtpFromEnv(opts.env ?? process.env);
    } catch (e) {
      opts.log?.("auth.email.config-invalid", { error: (e as Error).message });
      return null;
    }
  };
  return {
    configured: async () => !!read(),
    async send(user, mail) {
      const c = read();
      if (!c) {
        opts.log?.("auth.email.not-configured", { userId: user.id });
        return false;
      }
      // The operator's own server (it may be a relay on this host), so the private-network check does
      // not apply: no workspace can change this address.
      await smtpSend({
        host: c.host, port: c.port, security: c.security, username: c.username, password: c.password,
        allowPrivateNetwork: true, operatorConfigured: true, tls: opts.tlsCa ? { ca: opts.tlsCa } : undefined,
      }, { from: c.from, fromName: "SiteSense", to: [user.email], subject: mail.subject, text: mail.text, headers: { "X-SiteSense-Event": "auth.email" } });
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
