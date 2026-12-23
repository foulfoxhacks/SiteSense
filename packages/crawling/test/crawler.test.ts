import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crawl, isAllowed, parseRobots, parseSitemap, generateSitemap, extractPage, type CrawlCheckpoint } from "../src";
import { startFixtureSite } from "../../../tests/fixtures/site";

describe("robots.txt", () => {
  const r = parseRobots(`User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$\n\nUser-agent: SiteSenseBot\nDisallow: /nosite\nCrawl-delay: 2\nBogus line\nSitemap: https://x.test/s.xml`);
  it("uses longest match with Allow winning ties, wildcards and anchors", () => {
    expect(isAllowed(r, "https://x.test/private/a", "Other")).toBe(false);
    expect(isAllowed(r, "https://x.test/private/ok/1", "Other")).toBe(true);
    expect(isAllowed(r, "https://x.test/doc.pdf", "Other")).toBe(false);
    expect(isAllowed(r, "https://x.test/doc.pdf?x=1", "Other")).toBe(true);
  });
  it("selects the most specific user-agent group", () => {
    expect(isAllowed(r, "https://x.test/private/a", "SiteSenseBot/0.1")).toBe(true);
    expect(isAllowed(r, "https://x.test/nosite", "SiteSenseBot/0.1")).toBe(false);
  });
  it("collects sitemaps and reports syntax issues", () => {
    expect(r.sitemaps).toEqual(["https://x.test/s.xml"]);
    expect(r.issues.length).toBe(1);
  });
});

describe("sitemaps", () => {
  it("parses urlsets and indexes and round-trips generation", () => {
    const xml = generateSitemap([{ loc: "https://x.test/a?b=1&c=2" }, { loc: "https://x.test/b", lastmod: "2026-01-01" }]);
    const parsed = parseSitemap(xml);
    expect(parsed.kind).toBe("urlset");
    expect(parsed.entries.map((e) => e.loc)).toEqual(["https://x.test/a?b=1&c=2", "https://x.test/b"]);
    expect(parseSitemap(`<sitemapindex><sitemap><loc>https://x.test/s1.xml</loc></sitemap></sitemapindex>`).kind).toBe("index");
    expect(parseSitemap("<html></html>").kind).toBe("invalid");
  });
});

describe("extractPage", () => {
  it("excludes nav/footer from content and reads metadata", () => {
    const ex = extractPage(`<html lang="de"><head><title>T</title><link rel="canonical" href="/c"><meta name="robots" content="NOINDEX"></head>
      <body><nav><p>menu</p></nav><main><p>Hello world</p><a href="/x" rel="nofollow">x</a></main><footer><p>foot</p></footer></body></html>`, "https://x.test/p");
    expect(ex.text).toBe("Hello world");
    expect(ex.lang).toBe("de");
    expect(ex.metaRobots).toBe("noindex");
    expect(ex.links[0]).toMatchObject({ url: "https://x.test/x", nofollow: true });
  });
});

describe("crawl (live local fixture site)", () => {
  let site: Awaited<ReturnType<typeof startFixtureSite>>;
  beforeAll(async () => { site = await startFixtureSite(); });
  afterAll(async () => { await site.close(); });

  it("refuses private hosts unless explicitly allowed", async () => {
    await expect(crawl({ startUrl: site.origin })).rejects.toThrow(/non-public|Blocked/);
  });

  it("crawls, honours robots.txt, tracks redirects/loops and discovers sitemap URLs", async () => {
    const res = await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 0, concurrency: 4 });
    const byUrl = new Map(res.pages.map((p) => [new URL(p.url).pathname, p]));
    expect(res.stoppedReason).toBe("complete");
    expect(byUrl.get("/private/x")?.blockedByRobots).toBe(true);
    expect(site.hits).not.toContain("/private/x");
    expect(byUrl.get("/broken")?.status).toBe(404);
    expect(byUrl.get("/redir1")?.redirectChain.length).toBe(2);
    expect(byUrl.get("/loop1")?.redirectLoop).toBe(true);
    expect(byUrl.get("/orphan")?.via).toBe("sitemap");
    // utm-tagged self link normalizes to the home page: fetched once.
    expect(res.pages.filter((p) => new URL(p.url).pathname === "/").length).toBe(1);
  });

  it("enforces page budgets and reports budget stop", async () => {
    const res = await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 0, maxPages: 3 });
    expect(res.pages.length).toBe(3);
    expect(res.stoppedReason).toBe("budget");
  });

  it("rate-limits requests to one host", async () => {
    const t0 = Date.now();
    await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 150, maxPages: 3, concurrency: 4 }); // start, /about, /orphan: 3 fetches
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150 * 2);
  });

  it("resumes from a checkpoint without refetching completed pages", async () => {
    let cp: CrawlCheckpoint | undefined;
    const ac = new AbortController();
    let n = 0;
    await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 0, concurrency: 1, checkpointEvery: 1, signal: ac.signal,
      onPage: () => { if (++n === 3) ac.abort(); }, onCheckpoint: (c) => { cp = c; } });
    expect(cp!.visited.length).toBeGreaterThanOrEqual(3);
    const fetchedBefore = new Set(cp!.visited);
    const resumed = await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 0, resume: cp });
    for (const p of resumed.pages) expect(fetchedBefore.has(p.url)).toBe(false);
    expect(resumed.pages.length).toBeGreaterThan(0);
  });
});
