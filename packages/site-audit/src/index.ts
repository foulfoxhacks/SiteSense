/**
 * SiteAudit — deterministic technical SEO checks over a crawl result.
 * Every finding carries evidence taken from the crawl (status codes, header
 * values, tag contents) and the affected URLs. No LLM is involved.
 */
import { hasQuery, stripQuery } from "@sitesense/core";
import { isAllowed, linkDepths, type CrawlPage, type CrawlResult } from "@sitesense/crawling";

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export interface Finding {
  checkId: string;
  category: "indexability" | "links" | "metadata" | "content" | "security" | "performance" | "accessibility" | "international" | "structured-data" | "crawlability";
  severity: Severity;
  title: string;
  /** Stable key so re-runs can match a finding to its previous occurrence. */
  fingerprint: string;
  affectedUrls: string[];
  evidence: Record<string, unknown>;
  remediation: string;
}

export interface AuditOptions {
  maxDepth?: number;
  thinContentWords?: number;
  maxHtmlBytes?: number;
  titleMax?: number;
  descriptionMax?: number;
  userAgent?: string;
}

const SECURITY_HEADERS = ["strict-transport-security", "x-content-type-options", "content-security-policy", "referrer-policy"];
const BCP47 = /^(x-default|[a-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|\d{3}))?)$/i;


export function runAudit(crawl: CrawlResult, opts: AuditOptions = {}): Finding[] {
  const out: Finding[] = [];
  const add = (f: Omit<Finding, "fingerprint"> & { fingerprint?: string }) =>
    out.push({ ...f, fingerprint: f.fingerprint ?? `${f.checkId}:${[...f.affectedUrls].sort().join("|")}` });

  const fetched = crawl.pages.filter((p) => p.status !== null);
  const html = fetched.filter((p) => p.extract && p.status === 200);
  const statusOf = new Map<string, number | null>();
  // A link "works" when its redirect chain ends in a success, so key on the final status.
  for (const p of crawl.pages) statusOf.set(p.url, p.finalStatus);
  const indexable = (p: CrawlPage) =>
    p.status === 200 && !(p.extract?.metaRobots ?? "").includes("noindex") && !(p.headers["x-robots-tag"] ?? "").includes("noindex");

  // --- HTTP status ----------------------------------------------------------
  for (const p of fetched) {
    if (p.status! >= 500) add({ checkId: "http.5xx", category: "crawlability", severity: "critical", title: "Server error response", affectedUrls: [p.url], evidence: { status: p.status }, remediation: "Investigate server logs for this URL; 5xx responses stop search engines from indexing the page and waste crawl budget." });
    else if (p.status! >= 400) add({ checkId: "http.4xx", category: "crawlability", severity: p.via === "sitemap" ? "high" : "medium", title: `Client error ${p.status}`, affectedUrls: [p.url], evidence: { status: p.status, discoveredVia: p.via }, remediation: "Restore the page, redirect it to the closest equivalent, or remove links/sitemap entries pointing to it." });
  }
  for (const p of crawl.pages.filter((p) => p.error && !p.blockedByRobots)) {
    add({ checkId: "http.fetch-error", category: "crawlability", severity: "high", title: "Page could not be fetched", affectedUrls: [p.url], evidence: { error: p.error }, remediation: "Check DNS, TLS and server availability for this URL." });
  }

  // --- Redirects --------------------------------------------------------------
  for (const p of crawl.pages) {
    if (p.redirectLoop) add({ checkId: "redirect.loop", category: "crawlability", severity: "critical", title: "Redirect loop", affectedUrls: [p.url], evidence: { chain: p.redirectChain }, remediation: "Fix the redirect rules so the chain ends at a 200 page." });
    else if (p.redirectChain.length > 1) add({ checkId: "redirect.chain", category: "crawlability", severity: "medium", title: `Redirect chain of ${p.redirectChain.length} hops`, affectedUrls: [p.url], evidence: { chain: p.redirectChain.map((h) => `${h.status} ${h.url} -> ${h.location}`) }, remediation: `Redirect ${p.url} directly to ${p.finalUrl} and update internal links to the final URL.` });
    if (p.redirectChain.some((h) => h.status === 302 || h.status === 307) && !p.redirectLoop) add({ checkId: "redirect.temporary", category: "crawlability", severity: "low", title: "Temporary redirect", affectedUrls: [p.url], evidence: { chain: p.redirectChain }, remediation: "Use 301/308 if the move is permanent so signals consolidate on the target." });
  }

  // --- Metadata ----------------------------------------------------------------
  const titleMap = new Map<string, string[]>();
  const descMap = new Map<string, string[]>();
  for (const p of html.filter(indexable)) {
    const ex = p.extract!;
    if (!ex.title) add({ checkId: "meta.title-missing", category: "metadata", severity: "high", title: "Missing <title>", affectedUrls: [p.url], evidence: {}, remediation: "Add a unique, descriptive <title> element." });
    else {
      (titleMap.get(ex.title) ?? titleMap.set(ex.title, []).get(ex.title)!).push(p.url);
      if (ex.title.length > (opts.titleMax ?? 60)) add({ checkId: "meta.title-long", category: "metadata", severity: "low", title: "Title longer than typically displayed", affectedUrls: [p.url], evidence: { length: ex.title.length, title: ex.title }, remediation: "Shorten the title so the key topic appears early; search engines truncate long titles." });
    }
    if (ex.titleCount > 1) add({ checkId: "meta.title-multiple", category: "metadata", severity: "medium", title: "Multiple <title> elements", affectedUrls: [p.url], evidence: { count: ex.titleCount }, remediation: "Keep exactly one <title> in <head>." });
    if (!ex.metaDescription) add({ checkId: "meta.description-missing", category: "metadata", severity: "low", title: "Missing meta description", affectedUrls: [p.url], evidence: {}, remediation: "Add a meta description summarizing the page." });
    else {
      (descMap.get(ex.metaDescription) ?? descMap.set(ex.metaDescription, []).get(ex.metaDescription)!).push(p.url);
      if (ex.metaDescription.length > (opts.descriptionMax ?? 160)) add({ checkId: "meta.description-long", category: "metadata", severity: "info", title: "Long meta description", affectedUrls: [p.url], evidence: { length: ex.metaDescription.length }, remediation: "Keep descriptions concise; long ones are truncated." });
    }
    if (ex.h1.length === 0) add({ checkId: "content.h1-missing", category: "content", severity: "low", title: "No <h1> heading", affectedUrls: [p.url], evidence: {}, remediation: "Add one <h1> describing the page's main topic." });
    else if (ex.h1.length > 1) add({ checkId: "content.h1-multiple", category: "content", severity: "info", title: "Multiple <h1> headings", affectedUrls: [p.url], evidence: { h1: ex.h1 }, remediation: "Consider a single <h1> with <h2>-<h6> for subsections." });
    if (!ex.lang) add({ checkId: "i18n.lang-missing", category: "accessibility", severity: "medium", title: "Missing <html lang>", affectedUrls: [p.url], evidence: {}, remediation: "Declare the page language, e.g. <html lang=\"en\">; screen readers and search engines use it." });
    if (!ex.viewport) add({ checkId: "mobile.viewport-missing", category: "performance", severity: "medium", title: "No viewport meta tag", affectedUrls: [p.url], evidence: {}, remediation: "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> for mobile rendering." });
  }
  for (const [title, urls] of titleMap) if (urls.length > 1) add({ checkId: "meta.title-duplicate", category: "metadata", severity: "medium", title: `Duplicate title on ${urls.length} pages`, affectedUrls: urls, evidence: { title }, remediation: "Give each indexable page a unique title, or consolidate the pages if they are duplicates." });
  for (const [desc, urls] of descMap) if (urls.length > 1) add({ checkId: "meta.description-duplicate", category: "metadata", severity: "low", title: `Duplicate meta description on ${urls.length} pages`, affectedUrls: urls, evidence: { description: desc }, remediation: "Write a specific description per page." });

  // --- Canonicals --------------------------------------------------------------
  for (const p of html) {
    const c = p.extract!.canonicals;
    if (c.length > 1 && new Set(c).size > 1) add({ checkId: "canonical.conflicting", category: "indexability", severity: "high", title: "Conflicting canonical tags", affectedUrls: [p.url], evidence: { canonicals: c }, remediation: "Keep exactly one rel=canonical." });
    const first = c[0];
    if (!first) continue;
    let target: string;
    try {
      target = new URL(first, p.finalUrl).toString();
    } catch {
      add({ checkId: "canonical.invalid", category: "indexability", severity: "high", title: "Unparsable canonical URL", affectedUrls: [p.url], evidence: { canonical: first }, remediation: "Use an absolute, valid URL in rel=canonical." });
      continue;
    }
    if (!/^https?:\/\//i.test(first)) add({ checkId: "canonical.relative", category: "indexability", severity: "low", title: "Relative canonical URL", affectedUrls: [p.url], evidence: { canonical: first }, remediation: "Use absolute canonical URLs to avoid misinterpretation." });
    const ts = statusOf.get(target);
    if (ts !== undefined && ts !== null && (ts !== 200 || crawl.pages.find((q) => q.url === target)?.redirectChain.length)) add({ checkId: "canonical.non-200", category: "indexability", severity: "high", title: "Canonical points to a non-200 URL", affectedUrls: [p.url], evidence: { canonical: target, status: ts }, remediation: "Point the canonical at the final, 200-status version of the page." });
    if ((p.extract!.metaRobots ?? "").includes("noindex") && target !== p.finalUrl) add({ checkId: "canonical.noindex-conflict", category: "indexability", severity: "medium", title: "noindex combined with canonical to another URL", affectedUrls: [p.url], evidence: { canonical: target, robots: p.extract!.metaRobots }, remediation: "Use either noindex or a cross-URL canonical, not both; the signals conflict." });
  }

  // --- Indexability vs sitemap and robots --------------------------------------
  const sitemapSet = new Set(crawl.sitemapUrls);
  for (const p of crawl.pages) {
    if (!sitemapSet.has(p.url)) continue;
    if (p.blockedByRobots) add({ checkId: "sitemap.robots-blocked", category: "indexability", severity: "high", title: "Sitemap URL blocked by robots.txt", affectedUrls: [p.url], evidence: {}, remediation: "Remove the URL from the sitemap or allow it in robots.txt." });
    else if (p.status === 200 && !indexable(p)) add({ checkId: "sitemap.noindex", category: "indexability", severity: "high", title: "Sitemap URL is noindex", affectedUrls: [p.url], evidence: { metaRobots: p.extract?.metaRobots, xRobotsTag: p.headers["x-robots-tag"] }, remediation: "Either remove noindex or drop the URL from the sitemap." });
    else if (p.redirectChain.length) add({ checkId: "sitemap.redirect", category: "indexability", severity: "medium", title: "Sitemap lists a redirecting URL", affectedUrls: [p.url], evidence: { finalUrl: p.finalUrl }, remediation: "List the final URL in the sitemap." });
  }
  for (const e of crawl.sitemapErrors) add({ checkId: "sitemap.error", category: "indexability", severity: "medium", title: "Sitemap problem", affectedUrls: [crawl.origin], evidence: { error: e }, fingerprint: `sitemap.error:${e}`, remediation: "Fix the sitemap so it is reachable and valid XML per sitemaps.org." });
  if (crawl.robotsStatus !== null && crawl.robotsStatus >= 500) add({ checkId: "robots.unreachable", category: "crawlability", severity: "critical", title: "robots.txt returns a server error", affectedUrls: [`${crawl.origin}/robots.txt`], evidence: { status: crawl.robotsStatus }, remediation: "Search engines treat 5xx robots.txt as disallow-all. Serve a 200 or 404." });
  for (const issue of crawl.robots?.issues ?? []) add({ checkId: "robots.syntax", category: "crawlability", severity: "low", title: "robots.txt syntax issue", affectedUrls: [`${crawl.origin}/robots.txt`], evidence: { issue }, fingerprint: `robots.syntax:${issue}`, remediation: "Correct the directive; unknown lines are ignored by crawlers." });
  if (crawl.robots && !isAllowed(crawl.robots, crawl.startUrl, opts.userAgent ?? "Googlebot")) add({ checkId: "robots.homepage-blocked", category: "crawlability", severity: "critical", title: "robots.txt blocks the start URL for Googlebot", affectedUrls: [crawl.startUrl], evidence: {}, remediation: "Review Disallow rules; the site may be entirely excluded from search." });
  for (const p of html) if ((p.extract!.metaRobots ?? "").includes("noindex") && p.via === "start") add({ checkId: "indexability.homepage-noindex", category: "indexability", severity: "critical", title: "Start page is noindex", affectedUrls: [p.url], evidence: { metaRobots: p.extract!.metaRobots }, remediation: "Remove noindex unless the site is intentionally hidden." });

  // --- Links ------------------------------------------------------------------
  const brokenInternal = new Map<string, Set<string>>();
  for (const l of crawl.links.filter((l) => l.internal)) {
    const s = statusOf.get(l.to);
    if (s !== undefined && s !== null && s >= 400) (brokenInternal.get(l.to) ?? brokenInternal.set(l.to, new Set()).get(l.to)!).add(l.from);
  }
  for (const [to, froms] of brokenInternal) add({ checkId: "links.broken-internal", category: "links", severity: "high", title: `Broken internal link (HTTP ${statusOf.get(to)})`, affectedUrls: [...froms], evidence: { target: to, status: statusOf.get(to) }, fingerprint: `links.broken-internal:${to}`, remediation: `Update or remove links to ${to}, or restore/redirect that URL.` });
  const extStatus = new Map(crawl.external.map((e) => [e.url, e]));
  const brokenExternal = new Map<string, Set<string>>();
  for (const l of crawl.links.filter((l) => !l.internal)) {
    const e = extStatus.get(l.to);
    if (e && (e.status === null || e.status >= 400) && e.status !== 403 && e.status !== 429) (brokenExternal.get(l.to) ?? brokenExternal.set(l.to, new Set()).get(l.to)!).add(l.from);
  }
  for (const [to, froms] of brokenExternal) add({ checkId: "links.broken-external", category: "links", severity: "medium", title: "Broken external link", affectedUrls: [...froms], evidence: { target: to, status: extStatus.get(to)?.status, error: extStatus.get(to)?.error }, fingerprint: `links.broken-external:${to}`, remediation: "Replace the link with a working source or remove it." });

  const inlinks = new Map<string, number>();
  for (const l of crawl.links) if (l.internal && l.from !== l.to) inlinks.set(l.to, (inlinks.get(l.to) ?? 0) + 1);
  for (const p of html) {
    if (p.via === "sitemap" && !inlinks.get(p.url) && !inlinks.get(p.finalUrl)) add({ checkId: "links.orphan", category: "links", severity: "medium", title: "Orphan page (in sitemap, no internal links)", affectedUrls: [p.url], evidence: { discoveredVia: "sitemap" }, remediation: "Link to this page from relevant pages so users and crawlers can reach it." });
  }
  const depths = linkDepths(crawl);
  const maxDepth = opts.maxDepth ?? 4;
  const deep = html.filter((p) => (depths.get(p.url) ?? 0) > maxDepth);
  if (deep.length) add({ checkId: "links.deep", category: "links", severity: "low", title: `${deep.length} pages more than ${maxDepth} clicks from the start page`, affectedUrls: deep.map((p) => p.url), evidence: { depths: Object.fromEntries(deep.map((p) => [p.url, depths.get(p.url)])) }, remediation: "Flatten navigation or add contextual links to reduce click depth." });
  for (const p of html) {
    const n = p.extract!.links.filter((l) => l.url && new URL(l.url).origin === crawl.origin).length;
    if (n === 0 && p.via !== "start") add({ checkId: "links.dead-end", category: "links", severity: "info", title: "Page has no internal links out", affectedUrls: [p.url], evidence: {}, remediation: "Add navigation or contextual links." });
  }

  // --- Parameter duplication -------------------------------------------------
  const byBase = new Map<string, string[]>();
  for (const p of html) if (hasQuery(p.url)) (byBase.get(stripQuery(p.url)) ?? byBase.set(stripQuery(p.url), []).get(stripQuery(p.url))!).push(p.url);
  for (const [base, urls] of byBase) if (urls.length > 1) add({ checkId: "urls.parameter-duplication", category: "crawlability", severity: "low", title: `${urls.length} parameterized variants of one path`, affectedUrls: urls, evidence: { base }, remediation: "Canonicalize parameter variants to the clean URL, or stop linking to them." });

  // --- Security ----------------------------------------------------------------
  if (crawl.origin.startsWith("http:")) add({ checkId: "security.no-https", category: "security", severity: "high", title: "Site served over plain HTTP", affectedUrls: [crawl.startUrl], evidence: {}, remediation: "Serve the site over HTTPS and redirect HTTP to HTTPS." });
  for (const p of html) if (p.extract!.insecureResources.length) add({ checkId: "security.mixed-content", category: "security", severity: "high", title: "Mixed content", affectedUrls: [p.url], evidence: { resources: p.extract!.insecureResources.slice(0, 20) }, remediation: "Load all subresources over HTTPS." });
  const startPage = html.find((p) => p.via === "start") ?? html[0];
  if (startPage) {
    const missing = SECURITY_HEADERS.filter((h) => !startPage.headers[h] && !(h === "strict-transport-security" && crawl.origin.startsWith("http:")));
    if (missing.length) add({ checkId: "security.headers", category: "security", severity: "low", title: "Missing security headers", affectedUrls: [startPage.url], evidence: { missing }, remediation: `Add: ${missing.join(", ")}.` });
  }

  // --- Content -------------------------------------------------------------
  const thin = opts.thinContentWords ?? 200;
  for (const p of html.filter(indexable)) if (p.extract!.wordCount < thin) add({ checkId: "content.thin", category: "content", severity: "low", title: "Thin content indicator", affectedUrls: [p.url], evidence: { words: p.extract!.wordCount, threshold: thin }, remediation: "This is an indicator, not a verdict: confirm the page satisfies its purpose; expand or consolidate if not." });

  // --- Accessibility / images ------------------------------------------------
  for (const p of html) {
    const noAlt = p.extract!.images.filter((i) => i.alt === null);
    if (noAlt.length) add({ checkId: "a11y.img-alt-missing", category: "accessibility", severity: "medium", title: noAlt.length === 1 ? "1 image without alt attribute" : `${noAlt.length} images without alt attribute`, affectedUrls: [p.url], evidence: { images: noAlt.slice(0, 20).map((i) => i.src) }, remediation: "Add alt text describing each image, or alt=\"\" for purely decorative images." });
  }

  // --- Performance indicators (from HTML only; not lab/field measurements) ----
  for (const p of html) {
    if (p.bytes > (opts.maxHtmlBytes ?? 500_000)) add({ checkId: "perf.html-size", category: "performance", severity: "low", title: "Large HTML document", affectedUrls: [p.url], evidence: { bytes: p.bytes }, remediation: "Reduce inline data/markup; large documents slow parsing." });
    if (p.extract!.renderBlocking.length > 3) add({ checkId: "perf.render-blocking", category: "performance", severity: "low", title: `${p.extract!.renderBlocking.length} render-blocking resources in <head>`, affectedUrls: [p.url], evidence: { resources: p.extract!.renderBlocking }, remediation: "Defer non-critical scripts and inline or split critical CSS." });
    if (p.fetchMs > 3000) add({ checkId: "perf.slow-response", category: "performance", severity: "medium", title: "Slow server response", affectedUrls: [p.url], evidence: { fetchMs: p.fetchMs, note: "Single observation from the crawler location" }, remediation: "Investigate server/application latency or add caching." });
  }

  // --- Structured data --------------------------------------------------------
  for (const p of html) for (const sd of p.extract!.structuredData) {
    if (!sd.valid) add({ checkId: "schema.invalid-json", category: "structured-data", severity: "high", title: "JSON-LD does not parse", affectedUrls: [p.url], evidence: { error: sd.error, snippet: sd.raw.slice(0, 200) }, fingerprint: `schema.invalid-json:${p.url}:${sd.raw.length}`, remediation: "Fix the JSON syntax; search engines ignore unparsable structured data." });
    else if (sd.error) add({ checkId: "schema.no-type", category: "structured-data", severity: "medium", title: "JSON-LD without @type", affectedUrls: [p.url], evidence: { snippet: sd.raw.slice(0, 200) }, remediation: "Declare a schema.org @type." });
  }

  // --- hreflang ---------------------------------------------------------------
  const hreflangOf = new Map(html.map((p) => [p.finalUrl, p.extract!.hreflang]));
  for (const p of html) for (const h of p.extract!.hreflang) {
    if (!BCP47.test(h.lang)) add({ checkId: "hreflang.invalid-code", category: "international", severity: "medium", title: "Invalid hreflang code", affectedUrls: [p.url], evidence: { hreflang: h.lang }, fingerprint: `hreflang.invalid-code:${p.url}:${h.lang}`, remediation: "Use ISO 639-1 language codes with optional ISO 3166-1 region, e.g. en-GB." });
    const back = hreflangOf.get(h.href);
    if (back && h.href !== p.finalUrl && !back.some((b) => b.href === p.finalUrl)) add({ checkId: "hreflang.no-return", category: "international", severity: "medium", title: "hreflang without return link", affectedUrls: [p.url], evidence: { alternate: h.href, lang: h.lang }, fingerprint: `hreflang.no-return:${p.url}:${h.href}`, remediation: "Alternates must link back to each other; add the reciprocal hreflang." });
  }

  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  return out.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
}

export function summarize(findings: Finding[]): Record<Severity, number> {
  const s: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) s[f.severity]++;
  return s;
}
