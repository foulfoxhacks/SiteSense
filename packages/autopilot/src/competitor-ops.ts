/**
 * CompetitorGraph operations. A competitor crawl reads public pages of a site the workspace named,
 * with the same crawler as for its own websites (robots.txt, budgets, rate limits, SSRF checks), a
 * slower default pace, and no checks of external links (so it sends nothing to other sites).
 */
import { crawl, robotsDirectives, type CrawlPage } from "@sitesense/crawling";
import { backlinksTo, pageTerms, type ObservedLink } from "@sitesense/competitor-graph";
import { sameSite } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import type { Operation } from "./operations";

const uuidRe = /^[0-9a-f-]{36}$/i;

/** Competitor crawls fetch at most two pages at a time, whatever the page budget. */
export const COMPETITOR_CONCURRENCY = 2;

export const crawlCompetitor: Operation<{ competitorId: string }, { competitorCrawlId: string; pages: number; backlinks: number; stoppedReason: string }> = {
  type: "crawl.competitor",
  agent: "competitor-agent",
  mutates: false, // reads public pages; changes only SiteSense's own data
  risk: "low",
  title: () => "Crawl a competitor site",
  expectedResult: "A page inventory with topic terms, and the links from its pages to your website",
  validate: (input) => {
    const i = input as { competitorId?: unknown };
    if (typeof i?.competitorId !== "string" || !uuidRe.test(i.competitorId)) throw new Error("competitorId must be a UUID");
    return { competitorId: i.competitorId };
  },
  cost: async (db, ws, input) => ({ crawl_pages: (await repo.getCompetitor(db, ws, input.competitorId))?.crawlMaxPages ?? 0 }),
  targets: (i) => [`competitor:${i.competitorId}`],
  async run(ctx, input) {
    const { db, workspaceId } = ctx;
    const comp = await repo.getCompetitor(db, workspaceId, input.competitorId);
    if (!comp) throw new Error("Competitor not found in this workspace");
    const site = await repo.getWebsite(db, workspaceId, comp.websiteId);
    if (!site) throw new Error("The website this competitor belongs to no longer exists");

    // A previous attempt that died mid-crawl leaves a running row; close it and start over.
    const prevId = ctx.previousResult?.competitorCrawlId as string | undefined;
    if (prevId) {
      const prev = await repo.getCompetitorCrawl(db, workspaceId, prevId);
      if (prev?.status === "running") await repo.finishCompetitorCrawl(db, workspaceId, prevId, { status: "failed", error: "Interrupted; retried as a new crawl" });
    }
    const run = await repo.createCompetitorCrawl(db, workspaceId, comp.id, comp.url);
    await ctx.saveProgress({ competitorCrawlId: run.id });
    const pages: CrawlPage[] = [];
    try {
      const res = await crawl({
        startUrl: comp.url, maxPages: comp.crawlMaxPages, maxDepth: comp.crawlMaxDepth, perHostDelayMs: comp.crawlDelayMs,
        concurrency: COMPETITOR_CONCURRENCY, allowPrivateNetwork: comp.allowPrivateNetwork, checkExternalLinks: false, signal: ctx.signal,
        onPage: (p) => { pages.push(p); },
        onCheckpoint: async () => { await ctx.heartbeat?.(); },
      });
      if (res.stoppedReason === "cancelled") {
        await repo.finishCompetitorCrawl(db, workspaceId, run.id, { status: "cancelled", stoppedReason: "cancelled", pagesCrawled: pages.length });
        throw new Error("Crawl cancelled");
      }
      await repo.insertCompetitorPages(db, workspaceId, run.id, pages.map((p) => ({
        url: p.url, finalUrl: p.finalUrl, status: p.status, title: p.extract?.title ?? null, h1: p.extract?.h1[0] ?? null, wordCount: p.extract?.wordCount ?? null,
        blockedByRobots: p.blockedByRobots, error: p.error,
        terms: p.extract && p.status === 200 ? pageTerms({ title: p.extract.title, h1: p.extract.h1, text: p.extract.text }) : [],
      })));
      const links = backlinksTo(res.links, site.url);
      await repo.recordBacklinks(db, workspaceId, {
        websiteId: site.id, sourceKind: "competitor", sourceId: comp.id, crawlId: run.id, observedAt: new Date(),
        crawledSourceUrls: pages.filter((p) => p.extract).map((p) => p.finalUrl), links,
      });
      await repo.consumeBudget(db, workspaceId, "crawl_pages", Math.min(pages.length, comp.crawlMaxPages));
      await repo.finishCompetitorCrawl(db, workspaceId, run.id, { status: "succeeded", pagesCrawled: pages.length, stoppedReason: res.stoppedReason, robotsStatus: res.robotsStatus });
      return { competitorCrawlId: run.id, pages: pages.length, backlinks: links.length, stoppedReason: res.stoppedReason };
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== "Crawl cancelled") await repo.finishCompetitorCrawl(db, workspaceId, run.id, { status: "failed", error: msg.slice(0, 1000), pagesCrawled: pages.length });
      throw e;
    }
  },
  async verify(ctx, _input, result) {
    const c = await repo.getCompetitorCrawl(ctx.db, ctx.workspaceId, result.competitorCrawlId);
    if (!c || c.status !== "succeeded") return { ok: false, detail: `Competitor crawl status is ${c?.status ?? "missing"}` };
    const stored = (await repo.listCompetitorPages(ctx.db, ctx.workspaceId, c.id)).length;
    if (stored === 0) return { ok: false, detail: "No pages were stored" };
    if (stored !== c.pagesCrawled) return { ok: false, detail: `Stored pages (${stored}) differ from crawl count (${c.pagesCrawled})` };
    return { ok: true, detail: `${stored} competitor pages stored; ${result.backlinks} links to your website observed` };
  },
};

/**
 * Links from one of the workspace's websites to its other websites, observed in a crawl of the
 * first, are backlinks of the others (source kind "website").
 */
export async function recordWebsiteBacklinks(db: Db, workspaceId: string, source: { id: string; url: string }, crawlId: string, pages: CrawlPage[]) {
  const links: ObservedLink[] = pages.flatMap((p) => {
    const nofollowAll = robotsDirectives(p.extract?.metaRobots, p.headers["x-robots-tag"]).nofollow;
    return (p.extract?.links ?? []).filter((l) => l.url).map((l) => ({ from: p.finalUrl, to: l.url!, text: l.text, nofollow: l.nofollow || nofollowAll }));
  });
  const crawled = pages.filter((p) => p.extract).map((p) => p.finalUrl);
  let total = 0;
  for (const target of await repo.listWebsites(db, workspaceId)) {
    if (target.id === source.id || sameSite(target.url, source.url)) continue;
    const found = backlinksTo(links, target.url);
    total += found.length;
    await repo.recordBacklinks(db, workspaceId, { websiteId: target.id, sourceKind: "website", sourceId: source.id, crawlId, observedAt: new Date(), crawledSourceUrls: crawled, links: found });
  }
  return total;
}
