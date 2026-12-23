/**
 * Delivers one webhook event (job type `webhook.deliver`). The request is a signed JSON POST:
 * SSRF-checked unless the webhook opted into private networks, never follows redirects, and
 * times out after 10 s. A non-2xx response throws, so the Execution Fabric retries it with
 * backoff; on the final attempt the delivery is marked failed and counted against the webhook.
 */
import { decryptSecret, safeFetch, signWebhook } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";

export const WEBHOOK_USER_AGENT = "SiteSense-Webhooks/0.1";

export interface DeliveryContext {
  secretKey: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export async function deliverWebhook(db: Db, job: { workspaceId: string; payload: unknown; attempts: number; maxAttempts: number }, ctx: DeliveryContext) {
  const { deliveryId } = job.payload as { deliveryId: string };
  const row = await repo.deliveryForSending(db, job.workspaceId, deliveryId);
  if (!row) return { skipped: "delivery deleted" };
  const { d, w } = row;
  if (d.status !== "pending") return { skipped: `already ${d.status}` };
  if (!w.enabled) {
    await repo.recordDeliveryAttempt(db, job.workspaceId, d.id, w.id, { ok: false, final: true, error: "Webhook disabled before delivery", durationMs: 0 });
    return { skipped: "webhook disabled" };
  }
  const body = JSON.stringify({ id: d.id, ...(d.payload as object) });
  const ts = Math.floor((ctx.now?.() ?? Date.now()) / 1000);
  const secret = decryptSecret(w.secretEnvelope, ctx.secretKey);
  const final = job.attempts >= job.maxAttempts;
  const started = Date.now();
  try {
    const { response, hops } = await safeFetch(w.url, {
      method: "POST",
      body,
      maxRedirects: 0,
      timeoutMs: 10_000,
      allowPrivateNetwork: w.allowPrivateNetwork,
      fetchImpl: ctx.fetchImpl,
      headers: {
        "content-type": "application/json",
        "user-agent": WEBHOOK_USER_AGENT,
        "x-sitesense-event": d.event,
        "x-sitesense-delivery": d.id,
        "x-sitesense-timestamp": String(ts),
        "x-sitesense-signature": signWebhook(secret, ts, body),
      },
    });
    await response.body?.cancel().catch(() => undefined);
    if (hops.length) throw Object.assign(new Error(`Endpoint redirected (HTTP ${hops[0]!.status}); webhooks do not follow redirects`), { status: hops[0]!.status });
    if (!response.ok) throw Object.assign(new Error(`Endpoint answered HTTP ${response.status}`), { status: response.status });
    await repo.recordDeliveryAttempt(db, job.workspaceId, d.id, w.id, { ok: true, final: true, responseStatus: response.status, durationMs: Date.now() - started });
    return { delivered: true, status: response.status };
  } catch (e) {
    const status = (e as { status?: number }).status;
    await repo.recordDeliveryAttempt(db, job.workspaceId, d.id, w.id, { ok: false, final, responseStatus: status, error: (e as Error).message, durationMs: Date.now() - started });
    throw e;
  }
}
