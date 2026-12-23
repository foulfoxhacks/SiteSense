/**
 * A KeywordBrain report for one website, read from stored Search Console rows. The period ends on the
 * latest day SiteSense has data for (not today: Google's final data lags), and is compared with the
 * period of the same length before it only when SiteSense has data for all of that earlier period.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { cannibalization, compare, periods, strikingDistance, totals, type Metrics, type PairTotals } from "./index";

export const REPORT_DAYS = [7, 28, 90] as const;

export interface KeywordReport {
  websiteId: string;
  /** Search Console properties the data came from. */
  properties: string[];
  coverage: { rows: number; first: string | null; last: string | null; fetchedAt: Date | null };
  current: { from: string; to: string; complete: boolean };
  previous: { from: string; to: string } | null;
  totals: { current: Metrics; previous: Metrics | null };
  queries: ReturnType<typeof compare>;
  pages: ReturnType<typeof compare>;
  striking: ReturnType<typeof strikingDistance>;
  cannibal: ReturnType<typeof cannibalization>;
  daily: Array<{ date: string } & Metrics>;
}

/** Null when there is no stored Search Console data for the website. */
export async function keywordReport(db: Db, workspaceId: string, websiteId: string, days: number): Promise<KeywordReport | null> {
  const coverage = await repo.gscCoverage(db, workspaceId, websiteId);
  if (!coverage.rows || !coverage.last || !coverage.first) return null;
  const p = periods(coverage.last, days);
  const hasPrevious = coverage.first <= p.previous.from;
  const [cur, prev, daily, conns] = await Promise.all([
    repo.gscPairTotals(db, workspaceId, websiteId, p.current.from, p.current.to),
    hasPrevious ? repo.gscPairTotals(db, workspaceId, websiteId, p.previous.from, p.previous.to) : Promise.resolve([] as PairTotals[]),
    repo.gscDailyTotals(db, workspaceId, websiteId, p.current.from, p.current.to),
    repo.listIntegrations(db, workspaceId, "google-search-console"),
  ]);
  const properties = [...new Set(conns.filter((c) => c.config.websiteId === websiteId && typeof c.config.siteUrl === "string").map((c) => String(c.config.siteUrl)))];
  return {
    websiteId, properties, coverage,
    current: { ...p.current, complete: coverage.first <= p.current.from },
    previous: hasPrevious ? p.previous : null,
    totals: { current: totals(cur), previous: hasPrevious ? totals(prev) : null },
    queries: compare(cur, prev, "query"),
    pages: compare(cur, prev, "page"),
    striking: strikingDistance(cur),
    cannibal: cannibalization(cur),
    daily: daily.map((d) => ({ date: d.date, ...totals([{ query: "", page: "", ...d }]) })),
  };
}
