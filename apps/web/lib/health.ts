import { createHmac, timingSafeEqual } from "node:crypto";

/** Header the recovery supervisor sends with its probes (apps/recovery/src/index.ts computes the same value). */
export const HEALTH_TOKEN_HEADER = "x-sitesense-health-token";

/** HMAC of a fixed label with SITESENSE_SECRET_KEY: only processes that have the key can compute it. */
export function healthProbeToken(secretKey: string): string {
  return createHmac("sha256", secretKey).update("sitesense-health-probe").digest("base64url");
}

/** True when the request carries the supervisor's probe token. */
export function isHealthProbe(headers: Headers, secretKey = process.env.SITESENSE_SECRET_KEY ?? ""): boolean {
  const got = headers.get(HEALTH_TOKEN_HEADER);
  if (!got || secretKey.length < 32) return false;
  const want = Buffer.from(healthProbeToken(secretKey));
  const have = Buffer.from(got);
  return have.length === want.length && timingSafeEqual(have, want);
}
