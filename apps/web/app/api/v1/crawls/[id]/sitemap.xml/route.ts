import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { generateSitemap, robotsDirectives, type CrawlPage } from "@sitesense/crawling";
import { normalizeUrl } from "@sitesense/core";
import { db } from "@/lib/db";
import { apiError, authorize, isUuid } from "@/lib/api";

/** XML sitemap of indexable 200 pages from a crawl (self-canonical, not noindex, not robots-blocked). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await authorize(req, "audit.read");
  if (ctx instanceof NextResponse) return ctx;
  if (!isUuid(id)) return apiError(400, "invalid_id", "Crawl id must be a UUID");
  const d = await db();
  if (!(await repo.getCrawl(d, ctx.workspaceId, id))) return apiError(404, "not_found", "Crawl not found");
  const pages = (await repo.allPageSnapshots(d, ctx.workspaceId, id)).map((r) => r.snapshot as CrawlPage);
  const entries = pages.filter((p) => {
    if (p.status !== 200 || !p.extract || p.blockedByRobots) return false;
    if (robotsDirectives(p.extract.metaRobots, p.headers["x-robots-tag"]).noindex) return false;
    const c = p.extract.canonicals[0];
    return !c || normalizeUrl(c, p.finalUrl) === p.finalUrl;
  }).map((p) => ({ loc: p.finalUrl, lastmod: p.headers["last-modified"] ? new Date(p.headers["last-modified"]).toISOString().slice(0, 10) : undefined }));
  return new NextResponse(generateSitemap(entries), { headers: { "content-type": "application/xml", "content-disposition": `attachment; filename="sitemap-${id.slice(0, 8)}.xml"` } });
}
