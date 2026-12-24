/**
 * The client address used for rate limits, Turnstile's remoteip and session records: the last
 * X-Forwarded-For entry (the one your reverse proxy added; earlier entries are set by the client and
 * can be forged), else X-Real-IP, else "unknown". Without a reverse proxy a client can choose its
 * address; the limits that do not depend on the address (per email, global) cover that case.
 * One rule for the whole app: apps/web/lib/rate-limit.ts uses this function too.
 */
export function clientAddress(headers: Headers): string {
  const xff = headers.get("x-forwarded-for");
  const last = xff?.split(",").map((s) => s.trim()).filter(Boolean).at(-1);
  return (last || headers.get("x-real-ip")?.trim() || "unknown").slice(0, 64);
}

/**
 * Header that carries clientAddress() to Better Auth (advanced.ipAddress.ipAddressHeaders). The
 * request handler always overwrites it, so a value sent by the client is never used.
 */
export const CLIENT_IP_HEADER = "x-sitesense-client-ip";

/** Copy of `headers` with CLIENT_IP_HEADER set from SiteSense's rule (for server-side auth.api calls too). */
export function withClientAddress(headers: Headers): Headers {
  const h = new Headers(headers);
  h.delete(CLIENT_IP_HEADER);
  const ip = clientAddress(headers);
  if (ip !== "unknown") h.set(CLIENT_IP_HEADER, ip);
  return h;
}
