/**
 * URL normalization, canonicalization and SSRF protection.
 * Every outbound request SiteSense makes on behalf of a user goes through
 * `assertPublicUrl` (directly or via `safeFetch`).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "gclid", "fbclid", "msclkid", "mc_cid", "mc_eid",
]);

export interface NormalizeOptions {
  /** Remove known tracking parameters (default true). */
  stripTracking?: boolean;
  /** Sort query parameters for stable identity (default true). */
  sortQuery?: boolean;
}

/**
 * Normalize a URL for identity comparison: lowercases scheme/host, removes
 * default ports, fragments, tracking params, resolves dot segments and sorts
 * the query. Returns null for non-http(s) or unparsable input.
 */
export function normalizeUrl(input: string, base?: string, opts: NormalizeOptions = {}): string | null {
  let u: URL;
  try {
    u = base ? new URL(input, base) : new URL(input);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  u.username = "";
  u.password = "";
  u.hostname = u.hostname.toLowerCase().replace(/\.$/, "");
  if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
  const params = [...u.searchParams.entries()].filter(
    ([k]) => !(opts.stripTracking ?? true) || !TRACKING_PARAMS.has(k.toLowerCase()),
  );
  if (opts.sortQuery ?? true) params.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
  u.search = "";
  for (const [k, v] of params) u.searchParams.append(k, v);
  // Collapse duplicate slashes in the path (not in the scheme).
  u.pathname = u.pathname.replace(/\/{2,}/g, "/");
  return u.toString();
}

/**
 * Registrable-ish site comparison: same host, ignoring a leading "www." and the scheme, and the
 * same explicit port (http://x and https://x match; x:8080 and x:8081 are different sites).
 */
export function sameSite(a: string, b: string): boolean {
  try {
    const key = (s: string) => { const u = new URL(s); return `${u.hostname.toLowerCase().replace(/^www\./, "")}:${u.port}`; };
    return key(a) === key(b);
  } catch {
    return false;
  }
}

export function hasQuery(url: string): boolean {
  try {
    return new URL(url).search.length > 1;
  } catch {
    return false;
  }
}

/** URL with its query string removed, used for parameter-duplication checks. */
export function stripQuery(url: string): string {
  const u = new URL(url);
  u.search = "";
  return u.toString();
}

// ---------------------------------------------------------------------------
// SSRF protection
// ---------------------------------------------------------------------------

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKS: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

/** True for loopback, private, link-local, CGNAT, multicast, reserved and documentation ranges. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (kind === 6) {
    const a = ip.toLowerCase();
    if (a === "::" || a === "::1") return true;
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(a) || a.startsWith("2001:db8") || a.startsWith("64:ff9b:");
  }
  return true; // not an IP at all: treat as unsafe
}

export class UnsafeUrlError extends Error {
  constructor(message: string, readonly url: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export interface UrlSafetyOptions {
  /** Explicit opt-in to crawl private/loopback hosts (local development only). */
  allowPrivateNetwork?: boolean;
  /** Injectable resolver for tests. */
  resolve?: (host: string) => Promise<string[]>;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);

/**
 * Throws UnsafeUrlError unless the URL is http(s) on a standard-looking port and
 * every address its host resolves to is public. DNS is checked at request time
 * (callers must re-check on each redirect hop).
 */
export async function assertPublicUrl(url: string, opts: UrlSafetyOptions = {}): Promise<void> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UnsafeUrlError("Unparsable URL", url);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UnsafeUrlError(`Scheme ${u.protocol} not allowed`, url);
  if (u.username || u.password) throw new UnsafeUrlError("Credentials in URL are not allowed", url);
  if (opts.allowPrivateNetwork) return;
  await resolvePublicHost(u.hostname, opts, url);
}

/**
 * Resolves a bare host name (or IP literal) and returns its addresses. Unless private networks are
 * allowed, throws UnsafeUrlError when the name is local or any address is non-public. Callers that
 * open their own sockets (SMTP) should connect to a returned address, so the address that was
 * checked is the one used.
 */
export async function resolvePublicHost(hostname: string, opts: UrlSafetyOptions = {}, label = hostname): Promise<string[]> {
  const host = hostname.replace(/^\[|\]$/g, "");
  const resolveAll = () => (isIP(host) ? Promise.resolve([host]) : (opts.resolve ?? defaultResolve)(host)).catch(() => {
    throw new UnsafeUrlError(`DNS resolution failed for ${host}`, label);
  });
  if (opts.allowPrivateNetwork) return resolveAll();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new UnsafeUrlError(`Host ${host} is a local name`, label);
  }
  const addresses = await resolveAll();
  if (addresses.length === 0) throw new UnsafeUrlError(`No addresses for ${host}`, label);
  const bad = addresses.find(isPrivateAddress);
  if (bad) throw new UnsafeUrlError(`Host ${host} resolves to non-public address ${bad}`, label);
  return addresses;
}

export interface SafeFetchHop {
  url: string;
  status: number;
  location?: string;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  hops: SafeFetchHop[];
  loop: boolean;
}

export interface SafeFetchOptions extends UrlSafetyOptions {
  maxRedirects?: number;
  method?: "GET" | "HEAD" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * fetch() that follows redirects manually, re-validating every hop against the
 * SSRF policy, and records the full redirect chain for audits.
 */
export async function safeFetch(url: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const max = opts.maxRedirects ?? 10;
  const doFetch = opts.fetchImpl ?? fetch;
  const hops: SafeFetchHop[] = [];
  const seen = new Set<string>();
  let current = url;
  for (let i = 0; ; i++) {
    await assertPublicUrl(current, opts);
    const res = await doFetch(current, {
      method: opts.method ?? "GET",
      redirect: "manual",
      headers: opts.headers,
      body: opts.method === "POST" ? opts.body : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      const next = new URL(loc, current).toString();
      hops.push({ url: current, status: res.status, location: next });
      await res.body?.cancel();
      seen.add(current);
      if (seen.has(next)) {
        return { response: res, finalUrl: next, hops, loop: true };
      }
      if (i >= max) return { response: res, finalUrl: next, hops, loop: false };
      current = next;
      continue;
    }
    return { response: res, finalUrl: current, hops, loop: false };
  }
}
