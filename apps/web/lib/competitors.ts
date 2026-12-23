import "server-only";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import type { CrawlPage } from "@sitesense/crawling";
import { pageTerms, type PageTerms } from "@sitesense/competitor-graph";

/** Topic terms of the pages in a website's latest succeeded crawl, computed from stored snapshots. */
export async function ownTopicPages(d: Db, workspaceId: string, websiteId: string): Promise<{ crawl: Awaited<ReturnType<typeof repo.getCrawl>>; pages: PageTerms[] }> {
  const crawl = (await repo.listCrawls(d, workspaceId, websiteId, 50)).find((c) => c.status === "succeeded") ?? null;
  if (!crawl) return { crawl: null, pages: [] };
  const pages = (await repo.allPageSnapshots(d, workspaceId, crawl.id)).map((r) => r.snapshot as CrawlPage)
    .filter((p) => p.extract && p.status === 200)
    .map((p) => ({ url: p.finalUrl, terms: pageTerms({ title: p.extract!.title, h1: p.extract!.h1, text: p.extract!.text }) }));
  return { crawl, pages };
}

/** "Observed in crawl of competitor.example on 23 Dec 2026" */
export function observedIn(host: string, at: Date) {
  return `Observed in crawl of ${host} on ${at.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}`;
}
