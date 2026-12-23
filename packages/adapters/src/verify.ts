/**
 * Verification of a remediation: does a page now show what the plan said (opSatisfied), and did the
 * change introduce new audit findings on the affected pages (auditDiff over a small audit of just
 * those pages, before and after). Pages are fetched with the crawler's SSRF-safe fetch and parsed with
 * the crawler's own extraction, so verification sees what a crawler sees.
 */
import { normalizeUrl, safeFetch } from "@sitesense/core";
import { DEFAULT_USER_AGENT, extractPage, type CrawlPage, type CrawlResult } from "@sitesense/crawling";
import { runAudit, runAuditAsync, type Finding } from "@sitesense/site-audit";
import type { PageState } from "./contract";
import { htmlPageState } from "./html-edit";
import type { PatchOp } from "./ops";

const directives = (s: string | null) => new Set((s ?? "").toLowerCase().split(",").map((d) => d.trim()).filter(Boolean));

/** Null when `state` shows the change `op` asked for, otherwise what differs. */
export function opSatisfied(op: PatchOp, state: PageState, pageUrl: string): string | null {
  switch (op.kind) {
    case "set-title": return state.title === op.value ? null : `title is ${JSON.stringify(state.title)}, expected ${JSON.stringify(op.value)}`;
    case "set-meta-description": return state.description === op.value ? null : `description is ${JSON.stringify(state.description)}, expected ${JSON.stringify(op.value)}`;
    case "set-canonical": {
      const got = state.canonical ? normalizeUrl(state.canonical, pageUrl) : null;
      return got === normalizeUrl(op.href) ? null : `canonical is ${JSON.stringify(state.canonical)}, expected ${op.href}`;
    }
    case "set-robots-meta": {
      const want = directives(op.value), got = directives(state.robots);
      const wantNo = want.has("noindex") || want.has("none"), gotNo = got.has("noindex") || got.has("none");
      const wantNf = want.has("nofollow") || want.has("none"), gotNf = got.has("nofollow") || got.has("none");
      return wantNo === gotNo && wantNf === gotNf ? null : `robots is ${JSON.stringify(state.robots)}, expected ${op.value}`;
    }
    case "add-json-ld": {
      const types = ([] as string[]).concat(op.data["@type"] as string | string[]);
      return types.every((t) => state.jsonLdTypes.includes(t)) ? null : `structured data ${types.join(", ")} not found`;
    }
    case "set-image-alt": {
      const imgs = state.images.filter((i) => i.src === op.src);
      if (!imgs.length) return `image ${op.src} not found`;
      return imgs.every((i) => i.alt === op.alt) ? null : `alt text of ${op.src} is ${JSON.stringify(imgs.find((i) => i.alt !== op.alt)?.alt ?? null)}`;
    }
    case "replace-link": {
      const from = normalizeUrl(op.from, pageUrl), to = normalizeUrl(op.to, pageUrl);
      const links = state.links.map((l) => normalizeUrl(l, pageUrl));
      if (links.includes(from)) return `a link to ${op.from} is still there`;
      return links.includes(to) ? null : `no link to ${op.to}`;
    }
    default: return null;
  }
}

export interface FetchOptions { allowPrivateNetwork: boolean; timeoutMs?: number; userAgent?: string }

const KEPT = ["content-type", "x-robots-tag", "content-security-policy", "strict-transport-security", "x-content-type-options", "referrer-policy"];

/** Fetches one page as the crawler would (no redirects followed beyond 5, 5 MB cap) into a CrawlPage. */
export async function fetchPage(url: string, o: FetchOptions): Promise<CrawlPage> {
  const page: CrawlPage = { url, finalUrl: url, status: null, finalStatus: null, depth: 0, via: "start", redirectChain: [], redirectLoop: false, contentType: null, headers: {}, bytes: 0, fetchMs: 0, notModified: false, blockedByRobots: false, error: null, extract: null };
  const t0 = Date.now();
  try {
    const r = await safeFetch(url, { allowPrivateNetwork: o.allowPrivateNetwork, timeoutMs: o.timeoutMs ?? 15_000, maxRedirects: 5, headers: { "user-agent": o.userAgent ?? DEFAULT_USER_AGENT, "cache-control": "no-cache" } });
    page.finalUrl = r.finalUrl;
    page.redirectChain = r.hops;
    page.redirectLoop = r.loop;
    page.status = r.hops[0]?.status ?? r.response.status;
    page.finalStatus = r.response.status;
    page.contentType = r.response.headers.get("content-type");
    page.headers = Object.fromEntries(KEPT.flatMap((h) => (r.response.headers.has(h) ? [[h, r.response.headers.get(h)!]] : [])));
    const body = await r.response.text();
    page.bytes = Buffer.byteLength(body);
    if (r.response.status === 200 && /html/i.test(page.contentType ?? "") && page.bytes <= 5 * 1024 * 1024) page.extract = extractPage(body, r.finalUrl);
  } catch (e) {
    page.error = (e as Error).message;
  }
  page.fetchMs = Date.now() - t0;
  return page;
}

export async function fetchText(url: string, o: FetchOptions): Promise<{ status: number | null; text: string | null; error?: string }> {
  try {
    const r = await safeFetch(url, { allowPrivateNetwork: o.allowPrivateNetwork, timeoutMs: o.timeoutMs ?? 15_000, maxRedirects: 0, headers: { "user-agent": o.userAgent ?? DEFAULT_USER_AGENT, "cache-control": "no-cache" } });
    return { status: r.response.status, text: r.response.status === 200 ? await r.response.text() : null };
  } catch (e) { return { status: null, text: null, error: (e as Error).message }; }
}

/** Page state from a fetched page (null when it is not an HTML 200). */
export function fetchedPageState(p: CrawlPage, path: string): PageState | null {
  if (!p.extract) return null;
  const x = p.extract;
  return { path, source: p.finalUrl, title: x.title, description: x.metaDescription, canonical: x.canonicals[0] ?? null, robots: x.metaRobots, jsonLdTypes: x.structuredData.flatMap((s) => s.types), images: x.images, links: x.links.map((l) => l.href), dynamic: [] };
}
export { htmlPageState };

/** Checks that only look at site structure, which a few-page audit cannot judge. */
const SITE_LEVEL = new Set(["links.orphan", "links.deep", "links.dead-end", "meta.title-duplicate", "meta.description-duplicate", "content.thin"]);

function pageCrawl(pages: CrawlPage[], startUrl: string): CrawlResult {
  const origin = new URL(startUrl).origin;
  const result: CrawlResult = {
    startUrl, origin, robots: null, robotsStatus: null, sitemapUrls: [], sitemapErrors: [], pages,
    links: pages.flatMap((p) => (p.extract?.links ?? []).filter((l) => l.url).map((l) => ({ from: p.finalUrl, to: l.url!, internal: l.url!.startsWith(origin), nofollow: l.nofollow, text: l.text }))),
    external: [], stoppedReason: "complete", rendered: { pages: 0, failed: 0 }, startedAt: "", finishedAt: "",
  };
  return result;
}

/** Runs the audit over just these pages (as fetched) and keeps page-level findings. */
export function pageAudit(pages: CrawlPage[], startUrl: string): Finding[] {
  return runAudit(pageCrawl(pages, startUrl)).filter((f) => !SITE_LEVEL.has(f.checkId));
}

/** pageAudit including asynchronous (isolated plugin) checks. */
export async function pageAuditAsync(pages: CrawlPage[], startUrl: string): Promise<Finding[]> {
  return (await runAuditAsync(pageCrawl(pages, startUrl))).filter((f) => !SITE_LEVEL.has(f.checkId));
}

/** A fingerprint that does not depend on the origin (twins are served on another host and port). */
export const relativeFingerprint = (f: Finding, origin: string) => f.fingerprint.split(origin).join("");

const isNoindex = (p: CrawlPage) => {
  const d = directives(p.extract?.metaRobots ?? null);
  for (const x of directives(p.headers["x-robots-tag"] ?? null)) d.add(x);
  return d.has("noindex") || d.has("none");
};
/**
 * Pages (by path) the audit could not judge before and can after: not reached, blocked by robots.txt,
 * not an HTML 200, or noindex before; an indexable HTML page after.
 */
export function revealedPaths(before: CrawlPage[], after: CrawlPage[]) {
  const path = (u: string) => new URL(u).pathname;
  const audited = new Set(before.filter((p) => p.extract && !p.blockedByRobots && !isNoindex(p)).map((p) => path(p.finalUrl)));
  return new Set(after.filter((p) => p.extract && !p.blockedByRobots && !isNoindex(p) && !audited.has(path(p.finalUrl))).map((p) => path(p.finalUrl)));
}

/**
 * introduced: new findings. revealed: new findings only on pages the audit could not judge before
 * (see revealedPaths); they existed already, so they are reported but are not regressions.
 */
export interface AuditDiff { resolved: Finding[]; introduced: Finding[]; revealed: Finding[]; persisting: number }
const SEVERE = new Set(["critical", "high", "medium"]);
export function auditDiff(before: Finding[], after: Finding[], originBefore: string, originAfter = originBefore, revealed: Set<string> = new Set()): AuditDiff {
  const b = new Map(before.map((f) => [relativeFingerprint(f, originBefore), f]));
  const a = new Map(after.map((f) => [relativeFingerprint(f, originAfter), f]));
  const fresh = [...a].filter(([k]) => !b.has(k)).map(([, f]) => f);
  const onRevealed = (f: Finding) => f.affectedUrls.length > 0 && f.affectedUrls.every((u) => revealed.has(new URL(u).pathname)) && !/^(indexability|canonical|sitemap|robots)\./.test(f.checkId);
  return {
    resolved: [...b].filter(([k]) => !a.has(k)).map(([, f]) => f),
    introduced: fresh.filter((f) => !onRevealed(f)),
    revealed: fresh.filter(onRevealed),
    persisting: [...a.keys()].filter((k) => b.has(k)).length,
  };
}
/** Introduced findings that count as a regression (medium severity or worse). */
export const regressions = (d: AuditDiff) => d.introduced.filter((f) => SEVERE.has(f.severity));
