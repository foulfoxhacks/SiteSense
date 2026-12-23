/**
 * KeywordBrain: analysis of Search Console rows as Google reported them. Pure functions; every number
 * is a sum or an impression-weighted mean of observed values. Nothing is estimated: no search volume,
 * difficulty or traffic forecast exists here.
 */

/** Observed totals for one query and page over a period (sums over days). */
export interface PairTotals {
  query: string;
  page: string;
  clicks: number;
  impressions: number;
  /** Sum over days of position x impressions, so means can be weighted by impressions. */
  positionImpressions: number;
}

export interface Metrics {
  clicks: number;
  impressions: number;
  /** clicks / impressions over the period, or null with no impressions. */
  ctr: number | null;
  /** Impression-weighted mean of Google's average position, or null with no impressions. */
  position: number | null;
}

export interface KeyMetrics extends Metrics { key: string }

const finish = (clicks: number, impressions: number, posImp: number): Metrics => ({
  clicks, impressions, ctr: impressions > 0 ? clicks / impressions : null, position: impressions > 0 ? posImp / impressions : null,
});

/** Totals of a whole period. */
export function totals(pairs: readonly PairTotals[]): Metrics {
  let c = 0, i = 0, p = 0;
  for (const r of pairs) { c += r.clicks; i += r.impressions; p += r.positionImpressions; }
  return finish(c, i, p);
}

export type Dimension = "query" | "page";

/** Groups by query or by page. Sorted by clicks, then impressions, then key. */
export function aggregate(pairs: readonly PairTotals[], by: Dimension): KeyMetrics[] {
  const m = new Map<string, [number, number, number]>();
  for (const r of pairs) {
    const k = r[by];
    const a = m.get(k) ?? [0, 0, 0];
    a[0] += r.clicks; a[1] += r.impressions; a[2] += r.positionImpressions;
    m.set(k, a);
  }
  return [...m].map(([key, [c, i, p]]) => ({ key, ...finish(c, i, p) }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.key.localeCompare(b.key));
}

export interface Change {
  key: string;
  current: Metrics | null;
  previous: Metrics | null;
  /** Differences of observed numbers (current minus previous). Null when one side has no data. */
  clicksDelta: number | null;
  impressionsDelta: number | null;
  /** Positive means the position number went up, which is worse in search results. */
  positionDelta: number | null;
  status: "new" | "gone" | "both";
}

/** Compares two periods of equal length, per query or page. */
export function compare(current: readonly PairTotals[], previous: readonly PairTotals[], by: Dimension): Change[] {
  const cur = new Map(aggregate(current, by).map((r) => [r.key, r]));
  const prev = new Map(aggregate(previous, by).map((r) => [r.key, r]));
  const keys = new Set([...cur.keys(), ...prev.keys()]);
  const out: Change[] = [];
  for (const key of keys) {
    const c = cur.get(key) ?? null, p = prev.get(key) ?? null;
    const strip = (x: KeyMetrics | null): Metrics | null => (x ? { clicks: x.clicks, impressions: x.impressions, ctr: x.ctr, position: x.position } : null);
    out.push({
      key, current: strip(c), previous: strip(p),
      clicksDelta: c && p ? c.clicks - p.clicks : null,
      impressionsDelta: c && p ? c.impressions - p.impressions : null,
      positionDelta: c?.position != null && p?.position != null ? c.position - p.position : null,
      status: c && p ? "both" : c ? "new" : "gone",
    });
  }
  return out.sort((a, b) => (b.current?.clicks ?? 0) - (a.current?.clicks ?? 0) || (b.current?.impressions ?? 0) - (a.current?.impressions ?? 0) || a.key.localeCompare(b.key));
}

export interface StrikingOptions {
  /** Inclusive position bounds. Defaults 8 and 20: just below or past the first page of ten results. */
  minPosition?: number;
  maxPosition?: number;
  /** Fewest impressions in the period. Default 20. */
  minImpressions?: number;
}

export interface StrikingQuery extends KeyMetrics {
  /** The page with the most impressions for this query. */
  topPage: string;
}

/** Queries ranking from position 8 to 20 (by default) with enough impressions, sorted by impressions. */
export function strikingDistance(pairs: readonly PairTotals[], o: StrikingOptions = {}): StrikingQuery[] {
  const min = o.minPosition ?? 8, max = o.maxPosition ?? 20, minImp = o.minImpressions ?? 20;
  const top = new Map<string, PairTotals>();
  for (const r of pairs) {
    const t = top.get(r.query);
    if (!t || r.impressions > t.impressions || (r.impressions === t.impressions && r.page < t.page)) top.set(r.query, r);
  }
  return aggregate(pairs, "query")
    .filter((q) => q.position !== null && q.position >= min && q.position <= max && q.impressions >= minImp)
    .map((q) => ({ ...q, topPage: top.get(q.key)!.page }))
    .sort((a, b) => b.impressions - a.impressions || a.key.localeCompare(b.key));
}

export interface CannibalOptions {
  /** Fewest impressions for the query in the period. Default 50. */
  minQueryImpressions?: number;
  /** A page counts when it has at least this share of the query's impressions. Default 0.1 (10 %). */
  minShare?: number;
  /** ...and at least this many impressions. Default 10. */
  minPageImpressions?: number;
}

export interface CannibalQuery {
  query: string;
  impressions: number;
  clicks: number;
  pages: Array<KeyMetrics & { share: number }>;
}

/**
 * Queries for which two or more pages of the site each get a meaningful share of the impressions.
 * Such pages compete for the same searches; which one Google shows varies. Sorted by impressions.
 */
export function cannibalization(pairs: readonly PairTotals[], o: CannibalOptions = {}): CannibalQuery[] {
  const minQ = o.minQueryImpressions ?? 50, minShare = o.minShare ?? 0.1, minPage = o.minPageImpressions ?? 10;
  const byQuery = new Map<string, PairTotals[]>();
  for (const r of pairs) {
    const list = byQuery.get(r.query);
    if (list) list.push(r); else byQuery.set(r.query, [r]);
  }
  const out: CannibalQuery[] = [];
  for (const [query, rs] of byQuery) {
    const t = totals(rs);
    if (t.impressions < minQ) continue;
    const pages = aggregate(rs, "page")
      .map((p) => ({ ...p, share: p.impressions / t.impressions }))
      .filter((p) => p.share >= minShare && p.impressions >= minPage)
      .sort((a, b) => b.impressions - a.impressions || a.key.localeCompare(b.key));
    if (pages.length >= 2) out.push({ query, impressions: t.impressions, clicks: t.clicks, pages });
  }
  return out.sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query));
}

/** Date arithmetic on YYYY-MM-DD strings (UTC, no time zone drift). */
export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A period of `days` days ending on `end`, and the period of the same length right before it. */
export function periods(end: string, days: number) {
  const start = addDays(end, -(days - 1));
  return { current: { from: start, to: end }, previous: { from: addDays(start, -days), to: addDays(start, -1) } };
}
