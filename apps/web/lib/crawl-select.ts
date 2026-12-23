import "server-only";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";

/** Resolve the crawl a report page shows: ?crawl=<id> if it belongs to the workspace, else the latest successful crawl. */
export async function resolveCrawl(d: Db, workspaceId: string, requested?: string) {
  const crawls = (await repo.listCrawls(d, workspaceId, undefined, 100)).filter((c) => c.status === "succeeded");
  const crawl = (requested && crawls.find((c) => c.id === requested)) || crawls[0] || null;
  return { crawl, crawls };
}
