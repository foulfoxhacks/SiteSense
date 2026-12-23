/**
 * RankSense automation: drop notifications after a Search Console sync, and the daily scheduled sync.
 * Positions come only from stored Search Console rows; SiteSense does not scrape search results.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { detectMovements, movementWindows, type Movement } from "@sitesense/rank-sense";
import { GSC_PROVIDER } from "@sitesense/integrations";
import { defaultGscRange } from "./gsc-ops";

/** Places a query's average position must worsen by, week over week, to notify. */
export const RANK_DROP_THRESHOLD = 3;
/** Impressions a query needs in each week to be judged. */
export const RANK_MIN_IMPRESSIONS = 20;
/** A connection is synced again by the schedule when its last sync started this long ago. */
export const GSC_SCHEDULE_INTERVAL_MS = 20 * 3600_000;

export interface RankCheck { end: string | null; drops: Movement[]; gains: Movement[]; notified: boolean; reason?: string }

/**
 * Compares the latest 7 days of stored data with the 7 days before (both must be fully synced) and
 * creates one "rank" notification per website and window when queries dropped. The notification goes
 * through notify(), so webhooks and email subscribed to notification.rank or notification.* get it.
 */
export async function checkRankMovements(db: Db, workspaceId: string, websiteId: string): Promise<RankCheck> {
  const cov = await repo.gscCoverage(db, workspaceId, websiteId);
  if (!cov.last || !cov.first) return { end: null, drops: [], gains: [], notified: false, reason: "No Search Console data" };
  const w = movementWindows(cov.last, 7);
  if (cov.first > w.previous.from) return { end: cov.last, drops: [], gains: [], notified: false, reason: `Needs data from ${w.previous.from}; the first synced day is ${cov.first}` };
  const days = await repo.gscQueryDaily(db, workspaceId, websiteId, w.previous.from, w.current.to);
  const moves = detectMovements(days, cov.last, { threshold: RANK_DROP_THRESHOLD, minImpressions: RANK_MIN_IMPRESSIONS });
  const drops = moves.filter((m) => m.kind === "drop");
  const gains = moves.filter((m) => m.kind === "gain");
  if (!drops.length) return { end: cov.last, drops, gains, notified: false };
  const dedupeKey = `rank:${websiteId}:${cov.last}`;
  if (await repo.notificationExists(db, workspaceId, dedupeKey)) return { end: cov.last, drops, gains, notified: false, reason: "Already notified for this week" };
  const site = await repo.getWebsite(db, workspaceId, websiteId);
  const host = site ? new URL(site.url).host : "your website";
  const list = drops.slice(0, 5).map((m) => `"${m.query}": ${m.previous.position.toFixed(1)} → ${m.current.position.toFixed(1)}`).join("; ");
  const n = await repo.notify(db, workspaceId, {
    kind: "rank",
    severity: drops.some((m) => m.change >= 10) ? "high" : "medium",
    title: `${drops.length} ${drops.length === 1 ? "query" : "queries"} dropped in Google for ${host}`,
    body: `Average position in Google Search Console, ${w.current.from} to ${w.current.to} compared with ${w.previous.from} to ${w.previous.to}: ${list}${drops.length > 5 ? `; and ${drops.length - 5} more` : ""}.`,
    link: `/app/rankings?website=${websiteId}`,
    dedupeKey,
  });
  return { end: cov.last, drops, gains, notified: !!n };
}

/**
 * Proposes a daily gsc.sync (last 28 days of final data, re-fetched so late corrections are kept) for each
 * active Search Console connection with a property, unless one started recently or is in flight.
 * Called by the scheduler tick; policy decides whether it runs (default rule: allow, low risk).
 */
export async function scheduleSearchConsoleSyncs(db: Db, workspaceId: string, inFlight: Set<string>, propose: (input: { connectionId: string; startDate: string; endDate: string }) => Promise<string>, now = new Date()) {
  const ids: string[] = [];
  for (const c of await repo.listIntegrations(db, workspaceId, GSC_PROVIDER)) {
    if (c.status !== "connected" || typeof c.config.siteUrl !== "string" || inFlight.has(`integration:${c.id}`)) continue;
    const [last] = await repo.listGscSyncs(db, workspaceId, c.id, 1);
    if (last && now.getTime() - last.startedAt.getTime() < GSC_SCHEDULE_INTERVAL_MS) continue;
    ids.push(await propose({ connectionId: c.id, ...defaultGscRange(now) }));
  }
  return ids;
}
