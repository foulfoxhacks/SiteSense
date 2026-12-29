/**
 * Verification of a remediation: does a page now show what the plan said (opSatisfied), and did the
 * change introduce new audit findings on the affected pages (auditDiff over a small audit of just
 * those pages, before and after). Pages are fetched with the crawler's SSRF-safe fetch and parsed with
 * the crawler's own extraction, so verification sees what a crawler sees.
 */
import { normalizeUrl, safeFetch } from "@sitesense/core";
import { crawlDelay, DEFAULT_USER_AGENT, extractPage, isAllowed, parseRobots, parseSitemap, type CrawlPage, type CrawlResult, type Robots } from "@sitesense/crawling";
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
  return revealedAfter(new Set(auditedPaths(before)), after);
}
/** Paths of indexable HTML pages the audit could judge (see revealedPaths). */
export const auditedPaths = (pages: CrawlPage[]) => [...new Set(pages.filter((p) => p.extract && !p.blockedByRobots && !isNoindex(p)).map((p) => new URL(p.finalUrl).pathname))];
/** revealedPaths with the "before" side given as auditedPaths (kept across a resumed job). */
export function revealedAfter(audited: Set<string>, after: CrawlPage[]) {
  return new Set(auditedPaths(after).filter((p) => !audited.has(p)));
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

// ---- Site-level verification (Phase E3) ------------------------------------------------
//
// After a change is written, the changed pages alone cannot show regressions elsewhere on the site:
// a new title that duplicates another page's, a noindex on a page the sitemap lists, a canonical to a
// page that redirects, a link removed from the only page that linked somewhere (an orphan), a robots.txt
// that now blocks pages. So verification fetches a bounded neighbourhood of the change before and after
// writing, audits it with the site-level checks, and compares. The neighbourhood is the same URL set
// before and after, so checks that depend on what is in the set (orphans, duplicates) compare like with
// like. Fetching is polite (robots.txt is honoured, one request at a time with the site's crawl delay
// or robots Crawl-delay, whichever is longer) and SSRF-guarded (safeFetch on every hop, the website's
// allowPrivateNetwork setting), and only same-origin URLs are fetched.


export type ScopeReason = "start" | "changed" | "canonical" | "hreflang" | "link-target" | "linker" | "sitemap" | "same-title" | "same-description";
export interface ScopeEntry { url: string; reasons: ScopeReason[] }
export interface SiteScope { origin: string; entries: ScopeEntry[]; truncated: number }

/** Most pages a site-level verification fetches (SITESENSE_VERIFY_MAX_PAGES, 5 to 500, default 40). */
export const siteVerifyMaxPages = (env: NodeJS.ProcessEnv = process.env) => Math.max(5, Math.min(500, Number(env.SITESENSE_VERIFY_MAX_PAGES) || 40));

const PRIORITY: ScopeReason[] = ["start", "changed", "canonical", "hreflang", "link-target", "linker", "same-title", "same-description", "sitemap"];

/** URLs an operation names besides its own page: canonical targets, link targets, sitemap entries. */
export function opTargets(op: PatchOp, origin: string): Array<{ url: string; reason: ScopeReason }> {
  const abs = (u: string, base: string) => normalizeUrl(u, base);
  switch (op.kind) {
    case "set-canonical": { const u = abs(op.href, new URL(op.path, origin).toString()); return u ? [{ url: u, reason: "canonical" }] : []; }
    case "replace-link": {
      const base = new URL(op.path, origin).toString();
      return [abs(op.from, base), abs(op.to, base)].filter((u): u is string => !!u).map((url) => ({ url, reason: "link-target" as const }));
    }
    case "set-sitemap": return op.urls.map((u) => abs(u, origin)).filter((u): u is string => !!u).map((url) => ({ url, reason: "sitemap" as const }));
    default: return [];
  }
}

/** True when the operations change what robots.txt or the sitemap say about the whole site. */
export const opsTouchSiteFiles = (ops: PatchOp[]) => ops.some((o) => o.kind === "set-robots-txt" || o.kind === "set-sitemap");

export interface ScopeInput {
  siteUrl: string;
  ops: PatchOp[];
  /** The changed pages as fetched before the change (their links, canonical and hreflang are neighbours). */
  changed: CrawlPage[];
  /** From the latest completed crawl, when there is one: pages linking to a URL, and pages sharing a title or description. */
  known?: { linkersOf: (url: string) => string[]; sameTitle: string[]; sameDescription: string[] };
  /** URLs the live sitemaps list (before the change). */
  sitemapUrls: string[];
  max: number;
}

/** URLs whose inbound links matter for the change (changed pages, what they name, link targets): their linkers join the scope. */
export function scopeSeeds(siteUrl: string, ops: PatchOp[], changed: CrawlPage[]) {
  return buildSiteScope({ siteUrl, ops, changed, sitemapUrls: [], max: 10_000 }).entries.filter((e) => e.reasons.some((r) => r === "changed" || r === "link-target" || r === "canonical")).map((e) => e.url);
}

/**
 * The neighbourhood a change is verified on, ordered by priority and capped at `max`: the start page,
 * the changed pages, what they name (canonical, hreflang, link targets, op targets), the pages that link
 * to them or to a link target whose inbound links change, pages sharing their title or description, and,
 * when robots.txt or the sitemap change, the sitemap's URLs.
 */
export function buildSiteScope(i: ScopeInput): SiteScope {
  const origin = new URL(i.siteUrl).origin;
  const found = new Map<string, Set<ScopeReason>>();
  const add = (u: string | null | undefined, reason: ScopeReason) => {
    if (!u) return;
    const n = normalizeUrl(u);
    if (!n || new URL(n).origin !== origin) return;
    (found.get(n) ?? found.set(n, new Set()).get(n)!).add(reason);
  };
  add(new URL("/", origin).toString(), "start");
  const changedPaths = [...new Set(i.ops.map(opPathOf).filter((p): p is string => !!p))];
  for (const p of changedPaths) add(new URL(p, origin).toString(), "changed");
  for (const op of i.ops) for (const t of opTargets(op, origin)) add(t.url, t.reason);
  for (const p of i.changed) {
    add(p.finalUrl, "changed");
    const x = p.extract;
    if (!x) continue;
    for (const c of x.canonicals) add(normalizeUrl(c, p.finalUrl), "canonical");
    for (const hl of x.hreflang) add(hl.href, "hreflang");
    for (const l of x.links) add(l.url, "link-target");
  }
  if (i.known) {
    const watched = [...found].filter(([, r]) => r.has("changed") || r.has("link-target") || r.has("canonical")).map(([u]) => u);
    for (const u of watched) for (const l of i.known.linkersOf(u)) add(l, "linker");
    for (const u of i.known.sameTitle) add(u, "same-title");
    for (const u of i.known.sameDescription) add(u, "same-description");
  }
  if (opsTouchSiteFiles(i.ops)) for (const u of i.sitemapUrls) add(u, "sitemap");
  const rank = (r: Set<ScopeReason>) => Math.min(...[...r].map((x) => PRIORITY.indexOf(x)));
  const all = [...found].map(([url, r]) => ({ url, reasons: PRIORITY.filter((p) => r.has(p)), rank: rank(r) })).sort((a, b) => a.rank - b.rank);
  return { origin, entries: all.slice(0, i.max).map(({ url, reasons }) => ({ url, reasons })), truncated: Math.max(0, all.length - i.max) };
}
const opPathOf = (op: PatchOp) => ("path" in op ? op.path : null);

export interface SiteSnapshot { pages: CrawlPage[]; robots: Robots | null; robotsStatus: number | null; robotsText: string | null; sitemapUrls: string[]; sitemapErrors: string[]; requests: number; delayMs: number }
export interface SiteFetchOptions extends FetchOptions {
  delayMs: number;
  maxSitemapUrls?: number;
  signal?: AbortSignal;
  /** URLs fetched even when robots.txt disallows them: the changed pages, which the owner asked SiteSense to change and verify. */
  alwaysFetch?: Set<string>;
  /** robots.txt and sitemaps already fetched for this phase (fetchSiteFiles). */
  files?: Awaited<ReturnType<typeof fetchSiteFiles>>;
}

/** robots.txt and the sitemaps it declares (plus /sitemap.xml), same origin only, bounded. */
export async function fetchSiteFiles(siteUrl: string, o: SiteFetchOptions) {
  const origin = new URL(siteUrl).origin;
  let requests = 1;
  const rt = await fetchText(`${origin}/robots.txt`, o);
  const robots = rt.status === 200 && rt.text !== null ? parseRobots(rt.text) : null;
  const queue = [...new Set([...(robots?.sitemaps ?? []), `${origin}/sitemap.xml`].map((u) => normalizeUrl(u)).filter((u): u is string => !!u && new URL(u).origin === origin))];
  const urls = new Set<string>();
  const errors: string[] = [];
  const max = o.maxSitemapUrls ?? 5000;
  for (let n = 0; queue.length && n < 5; n++) {
    const u = queue.shift()!;
    requests++;
    const r = await fetchText(u, o);
    if (r.status !== 200 || r.text === null) { if (r.status !== 404 || robots?.sitemaps.length) errors.push(`${u}: ${r.status ?? r.error}`); continue; }
    const s = parseSitemap(r.text);
    if (s.kind === "invalid") { errors.push(`${u}: ${s.errors.join("; ")}`); continue; }
    for (const e of s.entries) {
      const n2 = normalizeUrl(e.loc);
      if (!n2 || new URL(n2).origin !== origin) continue;
      if (s.kind === "index") queue.push(n2); else if (urls.size < max) urls.add(n2);
    }
  }
  return { robots, robotsStatus: rt.status, robotsText: rt.text, sitemapUrls: [...urls], sitemapErrors: errors, requests };
}

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => { if (ms <= 0 || signal?.aborted) return res(); const t = setTimeout(res, ms); signal?.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });

/**
 * Fetches the site's robots.txt, sitemaps and every URL of `scope`, one request at a time with the
 * longer of `delayMs` and robots.txt's Crawl-delay (capped at 10 s) between requests. URLs robots.txt
 * disallows are not fetched (recorded as blocked, as the crawler does).
 */
export async function fetchSiteState(siteUrl: string, scope: SiteScope, o: SiteFetchOptions): Promise<SiteSnapshot> {
  const files = o.files ?? await fetchSiteFiles(siteUrl, o);
  const ua = o.userAgent ?? DEFAULT_USER_AGENT;
  const delayMs = Math.min(10_000, Math.max(o.delayMs, (files.robots ? crawlDelay(files.robots, ua) ?? 0 : 0) * 1000));
  const pages: CrawlPage[] = [];
  let requests = o.files ? 0 : files.requests;
  for (const e of scope.entries) {
    if (o.signal?.aborted) break;
    if (files.robots && !isAllowed(files.robots, e.url, ua) && !o.alwaysFetch?.has(e.url)) {
      pages.push({ url: e.url, finalUrl: e.url, status: null, finalStatus: null, depth: 0, via: "link", redirectChain: [], redirectLoop: false, contentType: null, headers: {}, bytes: 0, fetchMs: 0, notModified: false, blockedByRobots: true, error: null, extract: null });
      continue;
    }
    await wait(delayMs, o.signal);
    pages.push(await fetchPage(e.url, o));
    requests++;
  }
  return { pages, robots: files.robots, robotsStatus: files.robotsStatus, robotsText: files.robotsText, sitemapUrls: files.sitemapUrls, sitemapErrors: files.sitemapErrors, requests, delayMs };
}

/** Checks a neighbourhood cannot judge: click depth needs the whole link graph. */
const PARTIAL_GRAPH = new Set(["links.deep"]);

/** The snapshot as a crawl result: the start page is "start", sitemap-listed pages "sitemap", the rest "link". */
export function siteCrawl(s: SiteSnapshot, siteUrl: string): CrawlResult {
  const origin = new URL(siteUrl).origin;
  const start = normalizeUrl(new URL("/", origin).toString());
  const inSitemap = new Set(s.sitemapUrls);
  const pages = s.pages.map((p) => ({ ...p, via: (p.url === start ? "start" : inSitemap.has(p.url) ? "sitemap" : "link") as CrawlPage["via"] }));
  const base = pageCrawl(pages, `${origin}/`);
  return { ...base, robots: s.robots, robotsStatus: s.robotsStatus, sitemapUrls: s.sitemapUrls.slice(0, 50_000), sitemapErrors: s.sitemapErrors };
}

/** Full audit (site-level checks included) of a neighbourhood snapshot. */
export async function siteAuditAsync(s: SiteSnapshot, siteUrl: string): Promise<Finding[]> {
  return (await runAuditAsync(siteCrawl(s, siteUrl))).filter((f) => !PARTIAL_GRAPH.has(f.checkId));
}

export interface SiteDiff extends AuditDiff {
  /** Introduced findings that only narrow an existing group finding (a duplicate set that lost a member). Not regressions. */
  narrowed: Finding[];
  /** Introduced findings (and regressions) on the changed pages, and elsewhere on the site. */
  onChanged: Finding[];
  elsewhere: Finding[];
  regressions: Finding[];
}

/**
 * Compares the neighbourhood before and after the change. Regressions are introduced findings of medium
 * severity or worse, on the changed pages or elsewhere; findings only on pages the audit could not judge
 * before (revealed) and group findings that only lost members (narrowed) are reported, not regressions.
 */
export function siteDiff(before: { findings: Finding[]; auditedPaths: string[] }, after: { findings: Finding[]; pages: CrawlPage[] }, origin: string, changedUrls: string[]): SiteDiff {
  const d = auditDiff(before.findings, after.findings, origin, origin, revealedAfter(new Set(before.auditedPaths), after.pages));
  const rel = (u: string) => u.split(origin).join("");
  const narrows = (f: Finding) => f.affectedUrls.length > 0 && before.findings.some((b) => b.checkId === f.checkId && b.affectedUrls.length > f.affectedUrls.length && f.affectedUrls.every((u) => b.affectedUrls.map(rel).includes(rel(u))));
  const narrowed = d.introduced.filter(narrows);
  const introduced = d.introduced.filter((f) => !narrows(f));
  const changed = new Set(changedUrls.map((u) => normalizeUrl(u) ?? u));
  const onPage = (f: Finding) => f.affectedUrls.some((u) => changed.has(normalizeUrl(u) ?? u));
  const regressionsList = introduced.filter((f) => SEVERE.has(f.severity));
  return { ...d, introduced, narrowed, onChanged: introduced.filter(onPage), elsewhere: introduced.filter((f) => !onPage(f)), regressions: regressionsList };
}
