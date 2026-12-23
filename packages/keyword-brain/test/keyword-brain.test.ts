import { describe, expect, it } from "vitest";
import { aggregate, cannibalization, compare, periods, strikingDistance, totals, type PairTotals } from "../src/index";

/** A pair with an average position: positionImpressions = position x impressions. */
const pair = (query: string, page: string, clicks: number, impressions: number, position: number): PairTotals => ({ query, page, clicks, impressions, positionImpressions: position * impressions });

describe("aggregate and totals", () => {
  it("sums clicks and impressions, recomputes CTR from sums, and weights position by impressions", () => {
    const rows = [pair("seo audit", "/a", 10, 100, 2), pair("seo audit", "/b", 0, 300, 10), pair("robots", "/a", 5, 50, 1)];
    expect(totals(rows)).toEqual({ clicks: 15, impressions: 450, ctr: 15 / 450, position: (200 + 3000 + 50) / 450 });
    const q = aggregate(rows, "query");
    expect(q.map((r) => r.key)).toEqual(["seo audit", "robots"]);
    // Not the plain mean of 2 and 10 (6): the page with 300 impressions weighs three times as much.
    expect(q[0]).toEqual({ key: "seo audit", clicks: 10, impressions: 400, ctr: 0.025, position: 8 });
    expect(aggregate(rows, "page")[0]).toMatchObject({ key: "/a", clicks: 15, impressions: 150 });
    expect(totals([])).toEqual({ clicks: 0, impressions: 0, ctr: null, position: null });
  });
});

describe("compare", () => {
  it("reports observed differences and new or gone keys, never a forecast", () => {
    const cur = [pair("a", "/x", 20, 200, 3), pair("new one", "/y", 1, 10, 9)];
    const prev = [pair("a", "/x", 10, 100, 5), pair("gone one", "/z", 4, 40, 7)];
    const c = compare(cur, prev, "query");
    expect(c.find((x) => x.key === "a")).toMatchObject({ clicksDelta: 10, impressionsDelta: 100, positionDelta: -2, status: "both" });
    expect(c.find((x) => x.key === "new one")).toMatchObject({ status: "new", clicksDelta: null, previous: null });
    expect(c.find((x) => x.key === "gone one")).toMatchObject({ status: "gone", current: null, positionDelta: null });
    expect(c.map((x) => x.key)).toEqual(["a", "new one", "gone one"]);
  });

  it("builds equal, adjacent periods", () => {
    expect(periods("2026-03-28", 28)).toEqual({ current: { from: "2026-03-01", to: "2026-03-28" }, previous: { from: "2026-02-01", to: "2026-02-28" } });
    expect(periods("2026-01-07", 7).previous).toEqual({ from: "2025-12-25", to: "2025-12-31" });
  });
});

describe("striking distance", () => {
  it("keeps queries at positions 8 to 20 inclusive with enough impressions, with their top page", () => {
    const rows = [
      pair("at eight", "/p1", 1, 30, 8), pair("at twenty", "/p2", 0, 25, 20), pair("too high", "/p3", 9, 90, 7.99), pair("too low", "/p4", 0, 90, 20.01),
      pair("too few", "/p5", 0, 19, 12), pair("split", "/s1", 0, 30, 10), pair("split", "/s2", 1, 50, 14),
    ];
    const s = strikingDistance(rows);
    expect(s.map((q) => q.key)).toEqual(["split", "at eight", "at twenty"]);
    expect(s[0]).toMatchObject({ impressions: 80, topPage: "/s2", position: (300 + 700) / 80 });
    expect(strikingDistance(rows, { minPosition: 1, maxPosition: 8, minImpressions: 1 }).map((q) => q.key)).toEqual(["too high", "at eight"]);
  });
});

describe("cannibalization", () => {
  it("finds queries where two or more pages each get a meaningful share", () => {
    const rows = [
      pair("pricing", "/pricing", 30, 300, 2), pair("pricing", "/plans", 5, 120, 6), pair("pricing", "/blog/old", 0, 20, 30), // 20/440 < 10 %
      pair("solo", "/one", 10, 500, 1), pair("solo", "/two", 0, 9, 40), // second page under 10 impressions
      pair("rare", "/r1", 0, 20, 5), pair("rare", "/r2", 0, 20, 6), // query under 50 impressions
    ];
    const c = cannibalization(rows);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ query: "pricing", impressions: 440, clicks: 35 });
    expect(c[0]!.pages.map((p) => [p.key, Math.round(p.share * 100)])).toEqual([["/pricing", 68], ["/plans", 27]]);
    expect(cannibalization(rows, { minQueryImpressions: 1, minShare: 0.01, minPageImpressions: 1 }).map((q) => q.query)).toEqual(["solo", "pricing", "rare"]);
  });
});
