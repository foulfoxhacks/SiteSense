/**
 * Delivers one email notification (job type `email.deliver`) through the connection's SMTP server.
 * Temporary failures (connection errors, 4xx replies) throw, so the Execution Fabric retries them
 * with backoff. Permanent failures (5xx replies, refused sign-in, settings SiteSense refuses) are
 * recorded as failed at once and not retried: retrying would only repeat the same refusal.
 */
import { decryptSecret, smtpSend, SmtpError, type SmtpSecurity } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";

export interface EmailDeliveryContext {
  secretKey: string;
  signal?: AbortSignal;
  /** Extra trusted CA (PEM), for tests. Deployments use NODE_EXTRA_CA_CERTS. */
  tlsCa?: string;
  /** Base URL of the web app, to turn notification links into full links (SITESENSE_PUBLIC_URL). */
  publicUrl?: string;
}

interface Payload { event: string; occurredAt: string; data?: { title?: string; body?: string | null; severity?: string; link?: string | null; message?: string } }

/** Subject and plain-text body for one event. */
export function composeEmail(payload: Payload, publicUrl?: string) {
  const d = payload.data ?? {};
  const isTest = payload.event === "email.test";
  const title = isTest ? "Test email" : (d.title ?? payload.event);
  const lines = [title, ""];
  if (isTest) lines.push(d.message ?? "This is a test email from SiteSense. If you can read it, email notifications work.", "");
  if (d.body) lines.push(d.body, "");
  if (d.severity) lines.push(`Severity: ${d.severity}`);
  if (d.link) lines.push(publicUrl ? `Open: ${publicUrl.replace(/\/+$/, "")}${d.link}` : `Where: ${d.link} in SiteSense`);
  lines.push(`Event: ${payload.event}`, `Time: ${payload.occurredAt}`, "", "--", "Sent by SiteSense because an email connection subscribes to this event. Change it under Settings > Email.");
  return { subject: `[SiteSense] ${title}`.slice(0, 200), text: lines.join("\n") };
}

export async function deliverEmail(db: Db, job: { workspaceId: string; payload: unknown; attempts: number; maxAttempts: number }, ctx: EmailDeliveryContext) {
  const { deliveryId } = job.payload as { deliveryId: string };
  const row = await repo.emailDeliveryForSending(db, job.workspaceId, deliveryId);
  if (!row) return { skipped: "delivery deleted" };
  const { d, c } = row;
  if (d.status !== "pending") return { skipped: `already ${d.status}` };
  if (c.status !== "connected") {
    await repo.recordEmailAttempt(db, job.workspaceId, d.id, c.id, { ok: false, final: true, error: `Connection ${c.status === "revoked" ? "removed" : "turned off"} before delivery`, durationMs: 0 });
    return { skipped: `connection ${c.status}` };
  }
  const cfg = c.config as { host: string; port: number; security: SmtpSecurity; username?: string; from: string; recipients: string[]; allowPrivateNetwork?: boolean };
  const password = c.credentialEnvelope ? decryptSecret(c.credentialEnvelope, ctx.secretKey) : undefined;
  const final = job.attempts >= job.maxAttempts;
  const { subject, text } = composeEmail(d.payload as Payload, ctx.publicUrl);
  const started = Date.now();
  try {
    const r = await smtpSend({
      host: cfg.host, port: cfg.port, security: cfg.security, username: cfg.username || undefined, password,
      allowPrivateNetwork: cfg.allowPrivateNetwork === true, signal: ctx.signal, tls: ctx.tlsCa ? { ca: ctx.tlsCa } : undefined,
    }, {
      from: cfg.from, fromName: "SiteSense", to: cfg.recipients, subject, text,
      headers: { "X-SiteSense-Event": d.event, "X-SiteSense-Delivery": d.id },
    });
    const note = r.rejected.length ? `Not accepted for ${r.rejected.map((x) => `${x.address} (${x.reply})`).join("; ")}` : undefined;
    await repo.recordEmailAttempt(db, job.workspaceId, d.id, c.id, { ok: true, final: true, replyCode: 250, error: note, durationMs: Date.now() - started });
    return { delivered: true, accepted: r.accepted.length, rejected: r.rejected.length, messageId: r.messageId };
  } catch (e) {
    const err = e as Error;
    const code = e instanceof SmtpError ? e.code : undefined;
    const permanent = e instanceof SmtpError && e.permanent;
    await repo.recordEmailAttempt(db, job.workspaceId, d.id, c.id, { ok: false, final: final || permanent, replyCode: code, error: err.message, durationMs: Date.now() - started });
    if (permanent) return { delivered: false, permanent: true, error: err.message.slice(0, 500) };
    throw e;
  }
}
