/**
 * URL normalization, canonicalization and SSRF protection.
 * Every outbound request SiteSense makes on behalf of a user goes through
 * `assertPublicUrl` (directly or via `safeFetch`).
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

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

/** Every IPv4 range that is not globally routable unicast (IANA special-purpose registry, plus multicast and broadcast). */
const V4_BLOCKS: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], // 240/4 includes 255.255.255.255
];
const V4_BLOCKLIST = new BlockList();
for (const [base, bits] of V4_BLOCKS) V4_BLOCKLIST.addSubnet(base, bits, "ipv4");

/**
 * Expands a valid IPv6 literal (optionally bracketed, with a zone id or an embedded dotted IPv4
 * tail) into its eight 16-bit groups. Returns null when it is not valid IPv6.
 */
function ipv6Groups(input: string): number[] | null {
  let s = input.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (isIP(s) !== 6) return null;
  const tail = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const n = ipv4ToInt(tail[2]!);
    s = `${tail[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  const parse = (p: string) => (p === "" ? [] : p.split(":").map((h) => parseInt(h, 16)));
  const head = parse(halves[0]!);
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = parse(halves[1]!);
  const fill = 8 - head.length - rest.length;
  if (fill < 0) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}

const v4From = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;

function isPrivateV6(g: number[]): boolean {
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // ::/96 (unspecified, loopback, deprecated IPv4-compatible) and ::ffff:0:0/96 (IPv4-mapped).
  if (zero(0, 5)) return g[5] === 0xffff ? V4_BLOCKLIST.check(v4From(g[6]!, g[7]!), "ipv4") : true;
  // ::ffff:0:a.b.c.d/96 (SIIT IPv4-translated).
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return V4_BLOCKLIST.check(v4From(g[6]!, g[7]!), "ipv4");
  // 64:ff9b::/96 well-known NAT64 prefix: judged by the embedded IPv4 address.
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return V4_BLOCKLIST.check(v4From(g[6]!, g[7]!), "ipv4");
  // 2002::/16 6to4: the embedded IPv4 address is the tunnel endpoint.
  if (g[0] === 0x2002) return V4_BLOCKLIST.check(v4From(g[1]!, g[2]!), "ipv4");
  // Only 2000::/3 is global unicast; everything else (ULA fc00::/7, link-local fe80::/10, site-local,
  // multicast ff00::/8, discard 100::/64, local-use NAT64 64:ff9b:1::/48, ...) is non-public.
  if ((g[0]! & 0xe000) !== 0x2000) return true;
  // 2001::/23 IETF protocol assignments (Teredo 2001::/32, benchmarking, ORCHID, ...).
  if (g[0] === 0x2001 && g[1]! < 0x200) return true;
  // Documentation ranges 2001:db8::/32 and 3fff::/20.
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;
  if (g[0] === 0x3fff && g[1]! < 0x1000) return true;
  return false;
}

/**
 * True for anything that is not a public unicast address: loopback, private, link-local, CGNAT,
 * multicast, broadcast, reserved and documentation ranges, and IPv6 forms that embed a non-public
 * IPv4 address (IPv4-mapped in dotted or hex form, IPv4-compatible, SIIT, NAT64, 6to4) or tunnel to
 * an unknown one (Teredo). Accepts bracketed IPv6 (`[::1]`) as URL hostnames carry it. Anything that
 * is not an IP literal at all is treated as unsafe.
 */
export function isPrivateAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  if (isIP(bare) === 4) return V4_BLOCKLIST.check(bare, "ipv4");
  const groups = ipv6Groups(bare);
  if (groups) return isPrivateV6(groups);
  return true; // not an IP at all: treat as unsafe
}

/**
 * Ports a public URL may use. Standard web ports, and any unprivileged port (>= 1024) except well-known
 * database / orchestration / cache ports that are never a website and are classic SSRF targets.
 * Privileged ports other than 80/443 (SSH, SMTP, ...) are refused. fetch() additionally refuses the
 * Fetch standard's "bad ports". Private-network opt-in (local development) skips this check.
 */
const DENIED_HIGH_PORTS = new Set([
  2375, 2376, 2379, 2380, 3306, 4001, 5432, 5984, 6379, 6443, 8500, 9200, 9300, 10250, 10255, 11211, 27017,
]);
export function isAllowedPort(u: URL): boolean {
  if (u.port === "") return true; // scheme default (80/443)
  const port = Number(u.port);
  if (port === 80 || port === 443) return true;
  return port >= 1024 && port <= 65535 && !DENIED_HIGH_PORTS.has(port);
}

export class UnsafeUrlError extends Error {
  constructor(message: string, readonly url: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

/**
 * The instance switch for private-network targets. A per-object opt-in ("allow private network" on a
 * website, competitor, webhook, email or Mastodon connection, which any workspace administrator can
 * tick) takes effect only when the operator sets SITESENSE_ALLOW_PRIVATE_NETWORK=1 in the server's
 * environment. Off by default, and enforced here in the guard, so no caller can skip it.
 */
export function instanceAllowsPrivateNetwork(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SITESENSE_ALLOW_PRIVATE_NETWORK === "1";
}

/** Whether these options really allow private targets: the opt-in AND (the instance switch OR operator configuration). */
export function privateNetworkAllowed(opts: Pick<UrlSafetyOptions, "allowPrivateNetwork" | "operatorConfigured">): boolean {
  return opts.allowPrivateNetwork === true && (opts.operatorConfigured === true || instanceAllowsPrivateNetwork());
}

export interface UrlSafetyOptions {
  /**
   * Opt-in to private/loopback hosts (local development). Takes effect only when the instance allows
   * it (SITESENSE_ALLOW_PRIVATE_NETWORK=1) or for operatorConfigured targets.
   */
  allowPrivateNetwork?: boolean;
  /**
   * The target comes from the operator's own configuration (environment variables, code), not from a
   * workspace: the instance switch does not apply to its allowPrivateNetwork.
   */
  operatorConfigured?: boolean;
  /** Injectable resolver for tests. */
  resolve?: (host: string) => Promise<string[]>;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);

/**
 * Throws UnsafeUrlError unless the URL is http(s) on an allowed port and every address its host
 * resolves to is public. Use safeFetch to make the request: it connects only to the addresses checked
 * here, so DNS cannot answer differently between the check and the connection (DNS rebinding).
 */
export async function assertPublicUrl(url: string, opts: UrlSafetyOptions = {}): Promise<void> {
  await checkedAddresses(url, opts);
}

/** assertPublicUrl, returning the addresses that were checked (the ones a request may connect to). */
async function checkedAddresses(url: string, opts: UrlSafetyOptions): Promise<string[]> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UnsafeUrlError("Unparsable URL", url);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UnsafeUrlError(`Scheme ${u.protocol} not allowed`, url);
  if (u.username || u.password) throw new UnsafeUrlError("Credentials in URL are not allowed", url);
  const addresses = await resolvePublicHost(u.hostname, opts, url);
  if (!privateNetworkAllowed(opts) && !isAllowedPort(u)) throw new UnsafeUrlError(`Port ${u.port} not allowed`, url);
  return addresses;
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
  if (privateNetworkAllowed(opts)) return resolveAll();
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

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | Array<{ address: string; family: number }>, family?: number) => void;

/**
 * A `lookup` for net.connect / tls.connect that answers with addresses validated earlier and never
 * consults DNS. Honours a requested family and both callback shapes (`all: true` or a single address).
 */
export function pinnedLookup(addresses: string[]) {
  const entries = addresses.map((address) => ({ address: address.replace(/^\[|\]$/g, ""), family: isIP(address.replace(/^\[|\]$/g, "")) }));
  return (_hostname: string, options: { all?: boolean; family?: number | string } | number | LookupCallback, callback?: LookupCallback) => {
    const cb = (typeof options === "function" ? options : callback)!;
    const o = typeof options === "object" && options ? options : {};
    const fam = typeof options === "number" ? options : o.family === "IPv4" ? 4 : o.family === "IPv6" ? 6 : Number(o.family ?? 0);
    const pool = fam === 4 || fam === 6 ? entries.filter((e) => e.family === fam) : entries;
    if (!pool.length) {
      const err: NodeJS.ErrnoException = new Error(`No checked IPv${fam} address`);
      err.code = "ENOTFOUND";
      return process.nextTick(cb, err);
    }
    if (o.all) process.nextTick(cb, null, pool);
    else process.nextTick(cb, null, pool[0]!.address, pool[0]!.family);
  };
}

/**
 * fetch() that follows redirects manually, re-validating every hop against the SSRF policy, and
 * records the full redirect chain for audits. Each hop connects only to the addresses that were
 * checked for it (a dispatcher whose lookup is pinned), so a DNS answer that changes after the check
 * cannot redirect the connection to a private address. TLS still uses the URL's host name for SNI and
 * certificate checks, and the Host header is the URL's.
 */
export async function safeFetch(url: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const max = opts.maxRedirects ?? 10;
  const doFetch = opts.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
  const hops: SafeFetchHop[] = [];
  const seen = new Set<string>();
  let current = url;
  // A transport supplied by the caller (fetchImpl) is code, not workspace configuration: today only the
  // preview twin's confinedFetch (packages/adapters/src/twin.ts), which can reach nothing but SiteSense's
  // own local preview server. Its private-network opt-in is therefore not subject to the instance switch.
  const safety: SafeFetchOptions = opts.fetchImpl && opts.operatorConfigured === undefined ? { ...opts, operatorConfigured: true } : opts;
  for (let i = 0; ; i++) {
    const addresses = await checkedAddresses(current, safety);
    const dispatcher = new Agent({ connect: { lookup: pinnedLookup(addresses) as never }, keepAliveTimeout: 1_000, keepAliveMaxTimeout: 1_000 });
    let res: Response;
    try {
      res = await doFetch(current, {
        method: opts.method ?? "GET",
        redirect: "manual",
        headers: opts.headers,
        body: opts.method === "POST" ? opts.body : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
        dispatcher,
      } as RequestInit);
    } finally {
      // Graceful: waits for this response's body to be read, then closes the pinned connection.
      void dispatcher.close().catch(() => undefined);
    }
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
