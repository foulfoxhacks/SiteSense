/**
 * SiteSense Scout crawler.
 *
 * HTML-only fetch crawler with: robots.txt compliance (cannot be disabled),
 * sitemap discovery, URL normalization, redirect-chain tracking, SSRF checks on
 * every hop, crawl budgets, per-host rate limiting, bounded concurrency,
 * bounded retries, conditional (incremental) requests, checkpoint/resume, and
 * cancellation. JavaScript rendering is optional and supplied by the caller (`render`, see
 * @sitesense/renderer): this module stays free of browser code.
 */
import { normalizeUrl, safeFetch, sameSite, UnsafeUrlError, type SafeFetchHop } from "@sitesense/core";
import { crawlDelay, isAllowed, parseRobots, type Robots } from "./robots";
import { parseSitemap } from "./sitemap";
import { extractPage, type PageExtract } from "./extract";
import { robotsDirectives } from "./directives";

export const DEFAULT_USER_AGENT = "SiteSenseBot/0.1 (+https://github.com/foulfoxhacks/sitesense)";

export interface FrontierItem {
  url: string;
  depth: number;
  /** "reference": named by a canonical or hreflang tag on a crawled page, not linked. */
  via: "start" | "link" | "sitemap" | "reference";
}

export interface CrawlCheckpoint {
  frontier: FrontierItem[];
  visited: string[];
  pagesDone: number;
}

export interface CrawlOptions {
  startUrl: string;
  maxPages?: number;
  maxDepth?: number;
  concurrency?: number;
  /** Minimum delay between requests to the same host. robots.txt Crawl-delay raises it. */
  perHostDelayMs?: number;
  userAgent?: string;
  allowPrivateNetwork?: boolean;
  /** The target was set by the operator, not a workspace user (e.g. a Digital Twin preview on loopback): private addresses are allowed without the instance switch. */
  operatorConfigured?: boolean;
  checkExternalLinks?: boolean;
  maxExternalChecks?: number;
  retries?: number;
  timeoutMs?: number;
  /** ETag / Last-Modified from a previous crawl for incremental recrawls. */
  previous?: Map<string, { etag?: string; lastModified?: string }>;
  resume?: CrawlCheckpoint;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onPage?: (page: CrawlPage) => void | Promise<void>;
  onCheckpoint?: (cp: CrawlCheckpoint) => void | Promise<void>;
  /** Pages between checkpoints. */
  checkpointEvery?: number;
  /**
   * Optional JavaScript rendering: HTML pages (up to maxPages per crawl run) are passed through
   * render() and parsed from the rendered DOM. When rendering fails the fetched HTML is used.
   */
  render?: { render: (url: string, html: string) => Promise<PageRenderResult>; maxPages: number };
}

export interface PageRenderResult {
  html: string;
  ms: number;
  requests: number;
  blocked: Array<{ url: string; reason: string }>;
  truncated: boolean;
  error: string | null;
}

/** How a page was rendered (stored with the page). */
export interface PageRendering {
  ms: number;
  requests: number;
  blocked: Array<{ url: string; reason: string }>;
  truncated: boolean;
  error: string | null;
}

export interface CrawlPage {
  url: string;
  finalUrl: string;
  /** Status of the first response (3xx for redirecting URLs). */
  status: number | null;
  /** Status at the end of the redirect chain. */
  finalStatus: number | null;
  depth: number;
  via: FrontierItem["via"];
  redirectChain: SafeFetchHop[];
  redirectLoop: boolean;
  contentType: string | null;
  headers: Record<string, string>;
  bytes: number;
  fetchMs: number;
  notModified: boolean;
  blockedByRobots: boolean;
  error: string | null;
  extract: PageExtract | null;
  /** Set when the page went through JavaScript rendering. */
  rendering?: PageRendering;
}

export interface CrawlLink {
  from: string;
  to: string;
  internal: boolean;
  nofollow: boolean;
  text: string;
}

export interface ExternalCheck {
  url: string;
  status: number | null;
  error: string | null;
}

export interface CrawlResult {
  startUrl: string;
  origin: string;
  robots: Robots | null;
  robotsStatus: number | null;
  sitemapUrls: string[];
  sitemapErrors: string[];
  pages: CrawlPage[];
  links: CrawlLink[];
  external: ExternalCheck[];
  stoppedReason: "complete" | "budget" | "cancelled";
  /** Pages passed through JavaScript rendering in this run, and how many of those failed. */
  rendered: { pages: number; failed: number };
  startedAt: string;
  finishedAt: string;
}

const KEPT_HEADERS = [
  "content-type", "x-robots-tag", "strict-transport-security", "content-security-policy",
  "x-content-type-options", "x-frame-options", "referrer-policy", "permissions-policy",
  "cache-control", "etag", "last-modified", "content-length", "server", "cf-cache-status", "age",
];
const MAX_BODY = 5 * 1024 * 1024;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function crawl(opts: CrawlOptions): Promise<CrawlResult> {
  const startedAt = new Date().toISOString();
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const start = normalizeUrl(opts.startUrl);
  if (!start) throw new Error(`Invalid start URL: ${opts.startUrl}`);
  const origin = new URL(start).origin;
  const maxPages = opts.maxPages ?? 500;
  const maxDepth = opts.maxDepth ?? 10;
  const retries = Math.min(opts.retries ?? 2, 5);
  const safety = { allowPrivateNetwork: opts.allowPrivateNetwork, operatorConfigured: opts.operatorConfigured, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 15000 };
  const baseHeaders = { "user-agent": ua, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" };

  // robots.txt — a fetch failure (5xx/network) means "assume disallow all" per RFC 9309; 4xx means allow all.
  let robots: Robots | null = null;
  let robotsStatus: number | null = null;
  try {
    const r = await safeFetch(`${origin}/robots.txt`, { ...safety, headers: baseHeaders });
    robotsStatus = r.response.status;
    if (r.response.ok) robots = parseRobots(await readCapped(r.response));
    else if (r.response.status >= 500) robots = parseRobots("User-agent: *\nDisallow: /");
  } catch (e) {
    if (e instanceof UnsafeUrlError) throw e;
    robots = parseRobots("User-agent: *\nDisallow: /");
  }
  const allowed = (u: string) => !robots || isAllowed(robots, u, ua);
  const delayMs = Math.max(opts.perHostDelayMs ?? 250, ((robots && crawlDelay(robots, ua)) ?? 0) * 1000);

  // Sitemaps (robots-declared, else /sitemap.xml), following indexes up to 50 documents.
  const sitemapUrls: string[] = [];
  const sitemapErrors: string[] = [];
  const toFetch = robots?.sitemaps.length ? [...robots.sitemaps] : [`${origin}/sitemap.xml`];
  const seenMaps = new Set<string>();
  while (toFetch.length && seenMaps.size < 50 && !opts.signal?.aborted) {
    const sm = toFetch.shift()!;
    if (seenMaps.has(sm)) continue;
    seenMaps.add(sm);
    try {
      const r = await safeFetch(sm, { ...safety, headers: baseHeaders });
      if (!r.response.ok) {
        if (robots?.sitemaps.includes(sm)) sitemapErrors.push(`${sm} returned HTTP ${r.response.status}`);
        await r.response.body?.cancel();
        continue;
      }
      const parsed = parseSitemap(await readCapped(r.response));
      sitemapErrors.push(...parsed.errors.map((e) => `${sm}: ${e}`));
      for (const e of parsed.entries) {
        const n = normalizeUrl(e.loc);
        if (!n) continue;
        if (parsed.kind === "index") toFetch.push(n);
        else sitemapUrls.push(n);
      }
    } catch (e) {
      sitemapErrors.push(`${sm}: ${(e as Error).message}`);
    }
  }

  const visited = new Set<string>(opts.resume?.visited ?? []);
  const frontier: FrontierItem[] = opts.resume?.frontier ? [...opts.resume.frontier] : [{ url: start, depth: 0, via: "start" }];
  const queued = new Set<string>([...visited, ...frontier.map((f) => f.url)]);
  if (!opts.resume) {
    for (const s of sitemapUrls) {
      if (sameSite(s, start) && !queued.has(s)) {
        frontier.push({ url: s, depth: 1, via: "sitemap" });
        queued.add(s);
      }
    }
  }

  const pages: CrawlPage[] = [];
  const links: CrawlLink[] = [];
  let pagesDone = opts.resume?.pagesDone ?? 0;
  let nextSlot = 0;
  let stoppedReason: CrawlResult["stoppedReason"] = "complete";
  const rendered = { pages: 0, failed: 0 };

  const checkpoint = async () => {
    await opts.onCheckpoint?.({ frontier: [...frontier], visited: [...visited], pagesDone });
  };

  const fetchOne = async (item: FrontierItem): Promise<CrawlPage> => {
    const page: CrawlPage = {
      url: item.url, finalUrl: item.url, status: null, finalStatus: null, depth: item.depth, via: item.via, redirectChain: [],
      redirectLoop: false, contentType: null, headers: {}, bytes: 0, fetchMs: 0, notModified: false,
      blockedByRobots: false, error: null, extract: null,
    };
    if (!allowed(item.url)) {
      page.blockedByRobots = true;
      return page;
    }
    const prev = opts.previous?.get(item.url);
    const headers: Record<string, string> = { ...baseHeaders };
    if (prev?.etag) headers["if-none-match"] = prev.etag;
    if (prev?.lastModified) headers["if-modified-since"] = prev.lastModified;
    for (let attempt = 0; attempt <= retries; attempt++) {
      // Per-host politeness: one request per delay window.
      const wait = nextSlot - Date.now();
      nextSlot = Math.max(Date.now(), nextSlot) + delayMs;
      if (wait > 0) await sleep(wait, opts.signal);
      const t0 = Date.now();
      try {
        const r = await safeFetch(item.url, { ...safety, headers });
        page.fetchMs = Date.now() - t0;
        page.finalStatus = r.response.status;
        page.status = r.hops[0]?.status ?? r.response.status;
        page.finalUrl = normalizeUrl(r.finalUrl) ?? r.finalUrl;
        page.redirectChain = r.hops;
        page.redirectLoop = r.loop;
        page.contentType = r.response.headers.get("content-type");
        page.headers = Object.fromEntries(KEPT_HEADERS.flatMap((h) => (r.response.headers.has(h) ? [[h, r.response.headers.get(h)!]] : [])));
        page.error = null;
        if (r.response.status === 304) {
          page.notModified = true;
          return page;
        }
        if (r.hops.length === 0 && (r.response.status >= 500 || r.response.status === 429) && attempt < retries) {
          await r.response.body?.cancel();
          await sleep(500 * 2 ** attempt, opts.signal);
          continue;
        }
        // Redirecting URLs are recorded as redirects; their target is crawled as its own page.
        if (page.contentType?.includes("html") && r.hops.length === 0 && r.response.status < 300) {
          const html = await readCapped(r.response);
          page.bytes = Buffer.byteLength(html);
          let source = html;
          if (opts.render && rendered.pages < opts.render.maxPages && !opts.signal?.aborted) {
            rendered.pages++;
            const out = await opts.render.render(page.finalUrl, html).catch((e: Error) => ({ html, ms: 0, requests: 0, blocked: [], truncated: false, error: e.message } as PageRenderResult));
            page.rendering = { ms: out.ms, requests: out.requests, blocked: out.blocked.slice(0, 20), truncated: out.truncated, error: out.error };
            if (out.error) rendered.failed++;
            else source = out.html;
          }
          page.extract = extractPage(source, page.finalUrl);
        } else {
          await r.response.body?.cancel();
        }
        return page;
      } catch (e) {
        page.fetchMs = Date.now() - t0;
        page.error = e instanceof UnsafeUrlError ? `Blocked: ${e.message}` : (e as Error).message;
        if (e instanceof UnsafeUrlError || attempt >= retries) return page;
        await sleep(500 * 2 ** attempt, opts.signal);
      }
    }
    return page;
  };

  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 16));
  let active = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      if (opts.signal?.aborted) stoppedReason = "cancelled";
      while (!opts.signal?.aborted && active < concurrency && frontier.length && pagesDone < maxPages) {
        const item = frontier.shift()!;
        if (visited.has(item.url)) continue;
        visited.add(item.url);
        active++;
        pagesDone++;
        fetchOne(item)
          .then(async (page) => {
            pages.push(page);
            const ex = page.extract;
            if (ex) {
              const nofollowAll = robotsDirectives(ex.metaRobots, page.headers["x-robots-tag"]).nofollow;
              for (const l of ex.links) {
                if (!l.url) continue;
                const internal = sameSite(l.url, start);
                links.push({ from: page.finalUrl, to: l.url, internal, nofollow: l.nofollow || nofollowAll, text: l.text });
                if (internal && !queued.has(l.url) && item.depth + 1 <= maxDepth) {
                  queued.add(l.url);
                  frontier.push({ url: l.url, depth: item.depth + 1, via: "link" });
                }
              }
              // Canonical and hreflang targets on this site are fetched too, so audits know their state.
              const refs = [ex.canonicals[0] ? normalizeUrl(ex.canonicals[0], page.finalUrl) : null, ...ex.hreflang.map((h) => h.href || null)];
              for (const r of refs) {
                if (r && sameSite(r, start) && !queued.has(r) && item.depth + 1 <= maxDepth) {
                  queued.add(r);
                  frontier.push({ url: r, depth: item.depth + 1, via: "reference" });
                }
              }
            }
            // Redirect targets on the same site are crawled too, so their state is known.
            if (page.finalUrl !== page.url && sameSite(page.finalUrl, start) && !queued.has(page.finalUrl)) {
              queued.add(page.finalUrl);
              frontier.push({ url: page.finalUrl, depth: item.depth, via: item.via });
            }
            await opts.onPage?.(page);
            if (pagesDone % (opts.checkpointEvery ?? 25) === 0) await checkpoint();
          })
          .catch(() => undefined)
          .finally(() => {
            active--;
            pump();
          });
      }
      if (active === 0) {
        if (!opts.signal?.aborted && frontier.length && pagesDone >= maxPages) stoppedReason = "budget";
        if (opts.signal?.aborted) stoppedReason = "cancelled";
        resolve();
      }
    };
    pump();
  });
  await checkpoint();

  // External link status checks (HEAD, falling back to GET on 405/501).
  const external: ExternalCheck[] = [];
  if (opts.checkExternalLinks && !opts.signal?.aborted) {
    const targets = [...new Set(links.filter((l) => !l.internal).map((l) => l.to))].slice(0, opts.maxExternalChecks ?? 100);
    for (const url of targets) {
      try {
        let r = await safeFetch(url, { ...safety, method: "HEAD", headers: { "user-agent": ua }, timeoutMs: 10000 });
        if (r.response.status === 405 || r.response.status === 501) {
          r = await safeFetch(url, { ...safety, headers: { "user-agent": ua }, timeoutMs: 10000 });
          await r.response.body?.cancel();
        }
        external.push({ url, status: r.response.status, error: null });
      } catch (e) {
        external.push({ url, status: null, error: (e as Error).message });
      }
    }
  }

  return { startUrl: start, origin, robots, robotsStatus, sitemapUrls, sitemapErrors, pages, links, external, stoppedReason, rendered, startedAt, finishedAt: new Date().toISOString() };
}

/** Shortest link-path depth from the start URL for every reached URL. */
export function linkDepths(result: Pick<CrawlResult, "startUrl" | "links" | "pages">): Map<string, number> {
  const adj = new Map<string, string[]>();
  for (const l of result.links) if (l.internal) (adj.get(l.from) ?? adj.set(l.from, []).get(l.from)!).push(l.to);
  // Redirects are edges too.
  for (const p of result.pages) if (p.finalUrl !== p.url) (adj.get(p.url) ?? adj.set(p.url, []).get(p.url)!).push(p.finalUrl);
  const depth = new Map<string, number>([[result.startUrl, 0]]);
  const q = [result.startUrl];
  while (q.length) {
    const u = q.shift()!;
    for (const v of adj.get(u) ?? []) {
      if (!depth.has(v)) {
        depth.set(v, depth.get(u)! + 1);
        q.push(v);
      }
    }
  }
  return depth;
}
