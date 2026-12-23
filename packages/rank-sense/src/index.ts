/**
 * RankSense: position history and movement detection from Google Search Console positions (observed,
 * per day and query). No search result scraping. A position is Google's average position for the
 * query, weighted here by impressions; positions with few impressions are noise, so every rule has an
 * impressions floor.
 */

/** One query on one day, summed over pages. */
export interface QueryDay {
  date: string;
  query: string;
  clicks: number;
  impressions: number;
  /** Sum of position x impressions. */
  positionImpressions: number;
}

export interface HistoryPoint { date: string; clicks: number; impressions: number; position: number | null }

/** Daily positions of one query, oldest first, with a point (position null) for days without impressions. */
export function positionHistory(days: readonly QueryDay[], query: string, from: string, to: string): HistoryPoint[] {
  const byDate = new Map<string, QueryDay>();
  for (const d of days) if (d.query === query) {
    const cur = byDate.get(d.date);
    byDate.set(d.date, cur ? { ...cur, clicks: cur.clicks + d.clicks, impressions: cur.impressions + d.impressions, positionImpressions: cur.positionImpressions + d.positionImpressions } : d);
  }
  const out: HistoryPoint[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const d = byDate.get(day);
    out.push({ date: day, clicks: d?.clicks ?? 0, impressions: d?.impressions ?? 0, position: d && d.impressions > 0 ? d.positionImpressions / d.impressions : null });
  }
  return out;
}

export interface MovementOptions {
  /** Days per window. Default 7. */
  windowDays?: number;
  /** Fewest impressions in each window. Default 20. */
  minImpressions?: number;
  /** Fewest places of change to count as significant. Default 3. */
  threshold?: number;
}

export interface Window { from: string; to: string }

export interface Movement {
  query: string;
  previous: { position: number; impressions: number; clicks: number };
  current: { position: number; impressions: number; clicks: number };
  /** current minus previous: positive is a drop (a higher position number is worse). */
  change: number;
  kind: "drop" | "gain";
}

export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The two adjacent windows ending on `end`. */
export function movementWindows(end: string, windowDays = 7): { current: Window; previous: Window } {
  const curFrom = addDays(end, -(windowDays - 1));
  return { current: { from: curFrom, to: end }, previous: { from: addDays(curFrom, -windowDays), to: addDays(curFrom, -1) } };
}

/**
 * Compares the latest window with the one before it. Only queries with enough impressions in both
 * windows are judged. Sorted by size of change, largest first.
 */
export function detectMovements(days: readonly QueryDay[], end: string, o: MovementOptions = {}): Movement[] {
  const n = o.windowDays ?? 7, minImp = o.minImpressions ?? 20, threshold = o.threshold ?? 3;
  const w = movementWindows(end, n);
  const acc = new Map<string, { cur: [number, number, number]; prev: [number, number, number] }>();
  for (const d of days) {
    const side = d.date >= w.current.from && d.date <= w.current.to ? "cur" : d.date >= w.previous.from && d.date <= w.previous.to ? "prev" : null;
    if (!side) continue;
    const a = acc.get(d.query) ?? { cur: [0, 0, 0], prev: [0, 0, 0] };
    a[side][0] += d.clicks; a[side][1] += d.impressions; a[side][2] += d.positionImpressions;
    acc.set(d.query, a);
  }
  const out: Movement[] = [];
  for (const [query, { cur, prev }] of acc) {
    if (cur[1] < minImp || prev[1] < minImp) continue;
    const current = { clicks: cur[0], impressions: cur[1], position: cur[2] / cur[1] };
    const previous = { clicks: prev[0], impressions: prev[1], position: prev[2] / prev[1] };
    const change = current.position - previous.position;
    if (Math.abs(change) < threshold) continue;
    out.push({ query, previous, current, change, kind: change > 0 ? "drop" : "gain" });
  }
  return out.sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.query.localeCompare(b.query));
}
