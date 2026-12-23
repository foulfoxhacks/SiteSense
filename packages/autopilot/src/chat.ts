/**
 * Posts one notification to Discord or Telegram (job type `chat.deliver`).
 * Temporary failures (network, timeouts, 429, 5xx) throw, so the Execution Fabric retries them with
 * backoff. A rejected webhook or token (4xx) is recorded as failed at once and marks the connection as
 * failing: retrying would repeat the refusal and, on Discord, count towards its invalid-request limit.
 */
import { decryptSecret } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { discordSend, telegramSend, DISCORD_PROVIDER } from "@sitesense/integrations";

export interface ChatDeliveryContext { secretKey: string; signal?: AbortSignal; publicUrl?: string }

interface Payload { event: string; occurredAt: string; data?: { title?: string; body?: string | null; severity?: string; link?: string | null; message?: string } }

/** Plain-text message for one event. No markup, so nothing in a notification is interpreted by the chat service. */
export function composeChat(payload: Payload, publicUrl?: string) {
  const d = payload.data ?? {};
  const isTest = payload.event === "chat.test";
  const lines = [`SiteSense: ${isTest ? "test message" : (d.title ?? payload.event)}`];
  if (isTest) lines.push(d.message ?? "If you can read this, SiteSense notifications reach this channel.");
  if (d.body) lines.push(d.body);
  if (d.severity) lines.push(`Severity: ${d.severity}`);
  if (d.link) lines.push(publicUrl ? `${publicUrl.replace(/\/+$/, "")}${d.link}` : `In SiteSense: ${d.link}`);
  return lines.join("\n");
}

export class ChatRetry extends Error {
  constructor(message: string, readonly retryAfterMs: number | null) { super(message); }
}

export async function deliverChat(db: Db, job: { workspaceId: string; payload: unknown; attempts: number; maxAttempts: number }, ctx: ChatDeliveryContext) {
  const { deliveryId } = job.payload as { deliveryId: string };
  const row = await repo.chatDeliveryForSending(db, job.workspaceId, deliveryId);
  if (!row) return { skipped: "delivery deleted" };
  const { d, c } = row;
  if (d.status !== "pending") return { skipped: `already ${d.status}` };
  if (c.status !== "connected") {
    await repo.recordChatAttempt(db, job.workspaceId, d.id, c.id, { ok: false, final: true, error: `Connection ${c.status === "revoked" ? "removed" : c.status === "error" ? "failing" : "turned off"} before delivery`, durationMs: 0 });
    return { skipped: `connection ${c.status}` };
  }
  if (!c.credentialEnvelope) {
    await repo.recordChatAttempt(db, job.workspaceId, d.id, c.id, { ok: false, final: true, refused: true, error: "The stored credential is missing", durationMs: 0 });
    return { skipped: "no credential" };
  }
  const secret = decryptSecret(c.credentialEnvelope, ctx.secretKey);
  const text = composeChat(d.payload as Payload, ctx.publicUrl);
  const started = Date.now();
  const r = c.provider === DISCORD_PROVIDER ? await discordSend(secret, text, ctx.signal) : await telegramSend(secret, String(c.config.chatId ?? ""), text, ctx.signal);
  const final = job.attempts >= job.maxAttempts;
  if (r.ok) {
    await repo.recordChatAttempt(db, job.workspaceId, d.id, c.id, { ok: true, final: true, httpStatus: r.status, durationMs: Date.now() - started });
    return { delivered: true, status: r.status };
  }
  await repo.recordChatAttempt(db, job.workspaceId, d.id, c.id, { ok: false, final: final || r.permanent, refused: r.permanent, httpStatus: r.status, error: r.message, durationMs: Date.now() - started });
  if (r.permanent) return { delivered: false, permanent: true, error: r.message.slice(0, 500) };
  throw new ChatRetry(r.message, r.retryAfterMs);
}
