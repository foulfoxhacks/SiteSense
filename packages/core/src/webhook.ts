/**
 * Webhook signatures. SiteSense signs `${timestamp}.${body}` with HMAC-SHA256 and sends
 *   X-SiteSense-Timestamp: <unix seconds>
 *   X-SiteSense-Signature: v1=<hex>
 * Receivers verify with verifyWebhookSignature (or the equivalent in their language) and reject
 * timestamps outside the tolerance to stop replays.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function verifyWebhookSignature(secret: string, timestampHeader: string | null, signatureHeader: string | null, body: string, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || !signatureHeader) return false;
  if (Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = Buffer.from(signWebhook(secret, ts, body));
  const given = Buffer.from(signatureHeader.trim());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Event filter: exact names, prefixes ending in `*`, or `*` for everything. */
export function eventMatches(patterns: string[], event: string): boolean {
  return patterns.some((p) => p === "*" || p === event || (p.endsWith("*") && event.startsWith(p.slice(0, -1))));
}
