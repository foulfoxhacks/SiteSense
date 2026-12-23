/** CompetitorGraph storage: competitors, their crawls and page inventories, and discovered backlinks. Every function filters on workspace. */
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "./client";
import * as t from "./schema";

export type Competitor = typeof t.competitors.$inferSelect;
export type CompetitorCrawl = typeof t.competitorCrawls.$inferSelect;
export type Backlink = typeof t.backlinks.$inferSelect;

export async function createCompetitor(db: Db, workspaceId: string, c: { websiteId: string; url: string; label?: string; allowPrivateNetwork?: boolean; crawlMaxPages?: number; crawlMaxDepth?: number; crawlDelayMs?: number; createdBy?: string }) {
  const [row] = await db.insert(t.competitors).values({ workspaceId, ...c, label: c.label ?? "" }).returning();
  return row!;
}

export async function listCompetitors(db: Db, workspaceId: string, websiteId?: string) {
  return db.select().from(t.competitors)
    .where(websiteId ? and(eq(t.competitors.workspaceId, workspaceId), eq(t.competitors.websiteId, websiteId)) : eq(t.competitors.workspaceId, workspaceId))
    .orderBy(asc(t.competitors.createdAt));
}

export async function getCompetitor(db: Db, workspaceId: string, id: string) {
  const [row] = await db.select().from(t.competitors).where(and(eq(t.competitors.workspaceId, workspaceId), eq(t.competitors.id, id)));
  return row ?? null;
}

export async function findCompetitor(db: Db, workspaceId: string, websiteId: string, url: string) {
  const [row] = await db.select().from(t.competitors).where(and(eq(t.competitors.workspaceId, workspaceId), eq(t.competitors.websiteId, websiteId), eq(t.competitors.url, url)));
  return row ?? null;
}

/** Removes a competitor, its crawls and the backlinks observed only on its pages. */
export async function deleteCompetitor(db: Db, workspaceId: string, id: string) {
  return db.transaction(async (tx) => {
    const gone = await tx.delete(t.competitors).where(and(eq(t.competitors.workspaceId, workspaceId), eq(t.competitors.id, id))).returning({ id: t.competitors.id });
    if (!gone.length) return false;
    await tx.delete(t.backlinks).where(and(eq(t.backlinks.workspaceId, workspaceId), eq(t.backlinks.sourceKind, "competitor"), eq(t.backlinks.sourceId, id)));
    return true;
  });
}

export async function createCompetitorCrawl(db: Db, workspaceId: string, competitorId: string, startUrl: string) {
  const [row] = await db.insert(t.competitorCrawls).values({ workspaceId, competitorId, startUrl }).returning();
  return row!;
}

export async function finishCompetitorCrawl(db: Db, workspaceId: string, id: string, patch: Partial<Pick<CompetitorCrawl, "status" | "pagesCrawled" | "stoppedReason" | "robotsStatus" | "error">>) {
  await db.update(t.competitorCrawls).set({ ...patch, finishedAt: new Date() }).where(and(eq(t.competitorCrawls.workspaceId, workspaceId), eq(t.competitorCrawls.id, id)));
}

export async function getCompetitorCrawl(db: Db, workspaceId: string, id: string) {
  const [row] = await db.select().from(t.competitorCrawls).where(and(eq(t.competitorCrawls.workspaceId, workspaceId), eq(t.competitorCrawls.id, id)));
  return row ?? null;
}

export async function listCompetitorCrawls(db: Db, workspaceId: string, competitorId?: string, limit = 50) {
  return db.select().from(t.competitorCrawls)
    .where(competitorId ? and(eq(t.competitorCrawls.workspaceId, workspaceId), eq(t.competitorCrawls.competitorId, competitorId)) : eq(t.competitorCrawls.workspaceId, workspaceId))
    .orderBy(desc(t.competitorCrawls.startedAt)).limit(limit);
}

/** The newest succeeded crawl of a competitor. */
export async function latestCompetitorCrawl(db: Db, workspaceId: string, competitorId: string) {
  const [row] = await db.select().from(t.competitorCrawls)
    .where(and(eq(t.competitorCrawls.workspaceId, workspaceId), eq(t.competitorCrawls.competitorId, competitorId), eq(t.competitorCrawls.status, "succeeded")))
    .orderBy(desc(t.competitorCrawls.startedAt)).limit(1);
  return row ?? null;
}

export async function insertCompetitorPages(db: Db, workspaceId: string, crawlId: string, rows: Array<Omit<typeof t.competitorPages.$inferInsert, "workspaceId" | "crawlId">>) {
  for (let i = 0; i < rows.length; i += 200) {
    await db.insert(t.competitorPages).values(rows.slice(i, i + 200).map((r) => ({ ...r, workspaceId, crawlId }))).onConflictDoNothing();
  }
}

export async function listCompetitorPages(db: Db, workspaceId: string, crawlId: string) {
  return db.select().from(t.competitorPages).where(and(eq(t.competitorPages.workspaceId, workspaceId), eq(t.competitorPages.crawlId, crawlId))).orderBy(asc(t.competitorPages.url));
}

export interface ObservedBacklink { sourceUrl: string; targetUrl: string; anchorText: string; nofollow: boolean }

/**
 * Records the links one crawl of a source observed to `websiteId`, then marks as lost every
 * earlier link from that source whose page was fetched again in this crawl but no longer has it.
 * Links on pages this crawl did not fetch (budget, errors) keep their state.
 */
export async function recordBacklinks(db: Db, workspaceId: string, input: {
  websiteId: string; sourceKind: "competitor" | "website"; sourceId: string; crawlId: string; observedAt: Date; crawledSourceUrls: string[]; links: ObservedBacklink[];
}) {
  const { websiteId, sourceKind, sourceId, crawlId, observedAt } = input;
  await db.transaction(async (tx) => {
    for (let i = 0; i < input.links.length; i += 200) {
      await tx.insert(t.backlinks).values(input.links.slice(i, i + 200).map((l) => ({
        workspaceId, websiteId, sourceKind, sourceId, sourceUrl: l.sourceUrl, targetUrl: l.targetUrl, anchorText: l.anchorText || null, nofollow: l.nofollow,
        lastCrawlId: crawlId, firstSeenAt: observedAt, lastSeenAt: observedAt,
      }))).onConflictDoUpdate({
        target: [t.backlinks.websiteId, t.backlinks.sourceKind, t.backlinks.sourceUrl, t.backlinks.targetUrl],
        set: { anchorText: sql`excluded.anchor_text`, nofollow: sql`excluded.nofollow`, lastCrawlId: crawlId, lastSeenAt: observedAt, lostAt: null, sourceId },
      });
    }
    for (let i = 0; i < input.crawledSourceUrls.length; i += 500) {
      await tx.update(t.backlinks).set({ lostAt: observedAt }).where(and(
        eq(t.backlinks.workspaceId, workspaceId), eq(t.backlinks.websiteId, websiteId), eq(t.backlinks.sourceKind, sourceKind), eq(t.backlinks.sourceId, sourceId),
        isNull(t.backlinks.lostAt), lt(t.backlinks.lastSeenAt, observedAt), inArray(t.backlinks.sourceUrl, input.crawledSourceUrls.slice(i, i + 500)),
      ));
    }
  });
}

export async function listBacklinks(db: Db, workspaceId: string, opts: { websiteId?: string; sourceKind?: "competitor" | "website"; sourceId?: string; state?: "active" | "lost"; limit?: number } = {}) {
  const conds = [eq(t.backlinks.workspaceId, workspaceId)];
  if (opts.websiteId) conds.push(eq(t.backlinks.websiteId, opts.websiteId));
  if (opts.sourceKind) conds.push(eq(t.backlinks.sourceKind, opts.sourceKind));
  if (opts.sourceId) conds.push(eq(t.backlinks.sourceId, opts.sourceId));
  if (opts.state === "active") conds.push(isNull(t.backlinks.lostAt));
  if (opts.state === "lost") conds.push(sql`${t.backlinks.lostAt} is not null`);
  return db.select().from(t.backlinks).where(and(...conds)).orderBy(desc(t.backlinks.lastSeenAt), asc(t.backlinks.sourceUrl)).limit(opts.limit ?? 500);
}
