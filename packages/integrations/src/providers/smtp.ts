/**
 * Email notifications through an SMTP relay. Connections live in the generic `integrations` store
 * (provider "smtp"): settings in `config`, the password AES-256-GCM encrypted. Delivery runs on the
 * Execution Fabric as `email.deliver` jobs (packages/autopilot/src/email.ts).
 */
import { isEmailAddress, resolvePublicHost, smtpVerify, type SmtpSecurity } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { ConnectionSummary, HealthResult, IntegrationProvider, ProviderContext } from "../contract";
import { WEBHOOK_EVENT_CHOICES } from "./webhook-events";
import { SMTP_MAX_RECIPIENTS, SMTP_SECURITY_CHOICES } from "./smtp-choices";

const DEFAULT_PORT: Record<SmtpSecurity, number> = { starttls: 587, tls: 465, none: 25 };

/** Stored, non-secret settings of one SMTP connection. */
export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  from: string;
  recipients: string[];
  events: string[];
  allowPrivateNetwork: boolean;
}

export interface SmtpConfig extends SmtpSettings {
  label: string;
  password: string;
}

const asBool = (v: unknown) => v === true || v === "on" || v === "true" || v === "1";
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6_RE = /^\[?[0-9A-Fa-f:.]+\]?$/;

/** Splits a recipients field on commas, semicolons and whitespace. */
export function parseRecipients(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.map(String).join(",") : String(v ?? "");
  return [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
}

/** Reads the stored settings of a connection row. */
export function smtpSettings(config: Record<string, unknown>): SmtpSettings {
  return {
    host: String(config.host ?? ""),
    port: Number(config.port ?? 587),
    security: (["tls", "starttls", "none"].includes(String(config.security)) ? config.security : "starttls") as SmtpSecurity,
    username: String(config.username ?? ""),
    from: String(config.from ?? ""),
    recipients: Array.isArray(config.recipients) ? config.recipients.map(String) : [],
    events: Array.isArray(config.events) ? config.events.map(String) : [],
    allowPrivateNetwork: config.allowPrivateNetwork === true,
  };
}

type Row = Awaited<ReturnType<typeof repo.listIntegrations>>[number];

function summary(r: Row): ConnectionSummary {
  const c = smtpSettings(r.config);
  const facts = [`to: ${c.recipients.join(", ")}`, `events: ${c.events.join(", ")}`, `security: ${c.security}`];
  if (c.allowPrivateNetwork) facts.push("private network allowed");
  if (r.consecutiveFailures > 0) facts.push(`${r.consecutiveFailures} failed in a row`);
  const state = r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error";
  return { id: r.id, providerId: "smtp", label: r.label, state, facts, createdAt: r.createdAt };
}

async function find(ctx: ProviderContext, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, "smtp")).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}

const when = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const smtpProvider: IntegrationProvider<SmtpConfig> = {
  kind: "available",
  id: "smtp",
  name: "Email (SMTP)",
  category: "notifications",
  description: "Plain-text emails through your own SMTP server for each subscribed notification, retried with backoff.",
  auth: "password",
  capabilities: ["notifications.deliver"],
  managePath: "/app/settings/email",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "host", label: "SMTP server", type: "text", required: true },
    { key: "port", label: "Port", type: "number" },
    { key: "security", label: "Security", type: "select", options: SMTP_SECURITY_CHOICES },
    { key: "username", label: "Username", type: "text" },
    { key: "password", label: "Password", type: "secret" },
    { key: "from", label: "From address", type: "email", required: true },
    { key: "recipients", label: "Recipients", type: "emails", required: true, help: `Up to ${SMTP_MAX_RECIPIENTS} addresses.` },
    { key: "events", label: "Events", type: "multiselect", required: true, options: WEBHOOK_EVENT_CHOICES },
    { key: "allowPrivateNetwork", label: "Allow private network", type: "boolean", help: "Only for a server on your own network." },
  ],

  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const host = String(input.host ?? "").trim().toLowerCase();
    const allowPrivateNetwork = asBool(input.allowPrivateNetwork);
    const securityIn = String(input.security ?? "starttls");
    const security: SmtpSecurity = securityIn === "tls" || securityIn === "none" ? securityIn : "starttls";
    if (!["tls", "starttls", "none"].includes(securityIn)) errors.security = "Choose STARTTLS, TLS or none.";
    const portIn = String(input.port ?? "").trim();
    const port = portIn ? Number(portIn) : DEFAULT_PORT[security];
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = "Enter a port between 1 and 65535.";

    if (!host) errors.host = "Enter the SMTP server name, for example smtp.example.com.";
    else if (host.includes("://") || host.includes("/")) errors.host = "Enter only the server name, without smtp:// or a path.";
    else if (!HOST_RE.test(host) && !IPV6_RE.test(host)) errors.host = "That is not a valid server name.";
    else if (!allowPrivateNetwork) {
      try {
        await resolvePublicHost(host);
      } catch (e) {
        const msg = (e as Error).message;
        errors.host = /non-public address|local name/.test(msg) ? `${msg}. Tick "Allow private network" only for a server on your own network.` : `${msg}.`;
      }
    }

    const username = String(input.username ?? "").trim();
    const password = String(input.password ?? "");
    if (username.length > 254) errors.username = "That username is too long.";
    if (password.length > 1024) errors.password = "That password is too long.";
    if (username && !password) errors.password = "Enter the password for this username.";
    if (!username && password) errors.username = "Enter the username for this password.";
    if (security === "none") {
      if (username) errors.security = "Sign-in needs an encrypted connection. Choose STARTTLS or TLS, or remove the username.";
      else if (!allowPrivateNetwork) errors.security = "Unencrypted SMTP is only allowed for a server on your own network. Choose STARTTLS or TLS.";
    }

    const from = String(input.from ?? "").trim();
    if (!isEmailAddress(from)) errors.from = "Enter one email address, for example alerts@example.com.";
    const recipients = parseRecipients(input.recipients);
    const badRecipient = recipients.find((r) => !isEmailAddress(r));
    if (!recipients.length) errors.recipients = "Enter at least one recipient.";
    else if (badRecipient) errors.recipients = `"${badRecipient.slice(0, 80)}" is not a valid email address.`;
    else if (recipients.length > SMTP_MAX_RECIPIENTS) errors.recipients = `Enter at most ${SMTP_MAX_RECIPIENTS} recipients.`;

    const allowed = new Set<string>(WEBHOOK_EVENT_CHOICES.map((c) => c.value));
    const given = Array.isArray(input.events) ? input.events : input.events === undefined ? [] : [input.events];
    const events = given.map(String).filter((e) => allowed.has(e));
    if (!events.length) errors.events = "Choose at least one event.";

    if (Object.keys(errors).length) return { ok: false, errors };
    const label = String(input.label ?? "").trim().slice(0, 120) || `${from} via ${host}`;
    return { ok: true, config: { label, host, port, security, username, password, from, recipients, events, allowPrivateNetwork } };
  },

  async connect(ctx, c) {
    const { label, password, ...settings } = c;
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: "smtp", label, config: { ...settings }, secret: password || undefined,
      capabilities: { "notifications.deliver": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: summary(row) };
  },

  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, "smtp")).filter((r) => r.status !== "revoked").map(summary);
  },

  async health(ctx, id): Promise<HealthResult | null> {
    const r = await find(ctx, id);
    if (!r) return null;
    if (r.status === "disabled" && r.consecutiveFailures >= repo.EMAIL_DISABLE_AFTER) {
      return { ok: false, state: "failing", detail: `Switched off after ${r.consecutiveFailures} failed deliveries in a row. Last error: ${r.lastError ?? "unknown"}` };
    }
    if (r.status !== "connected") return { ok: false, state: "unknown", detail: "Turned off; nothing is being sent." };
    const c = smtpSettings(r.config);
    const password = c.username ? await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey) : null;
    if (c.username && !password) return { ok: false, state: "failing", detail: "The stored password is missing. Remove this connection and add it again." };
    try {
      const v = await smtpVerify({
        host: c.host, port: c.port, security: c.security, username: c.username || undefined, password: password ?? undefined,
        allowPrivateNetwork: c.allowPrivateNetwork, tls: ctx.tlsCa ? { ca: ctx.tlsCa } : undefined, timeoutMs: 10_000,
      });
      const checked = `Connected${v.tls ? " over TLS" : " without TLS"}${v.authenticated ? " and signed in" : ""}.`;
      if (r.consecutiveFailures > 0) {
        return { ok: false, state: "degraded", detail: `${checked} But ${r.consecutiveFailures} ${r.consecutiveFailures === 1 ? "delivery" : "deliveries"} failed in a row. Last error: ${r.lastError ?? "unknown"}` };
      }
      return { ok: true, state: "healthy", detail: r.lastSuccessAt ? `${checked} Last delivery succeeded at ${when(r.lastSuccessAt)}.` : `${checked} Nothing delivered yet; send a test to check the recipients.` };
    } catch (e) {
      return { ok: false, state: "failing", detail: `Connection check failed: ${(e as Error).message}` };
    }
  },

  async setEnabled(ctx, id, enabled) {
    if (!(await find(ctx, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },

  async revoke(ctx, id) {
    return repo.revokeIntegration(ctx.db, ctx.workspaceId, id);
  },
};
