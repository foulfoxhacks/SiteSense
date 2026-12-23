import { describe, expect, it } from "vitest";
import { addDays, detectMovements, movementWindows, positionHistory, type QueryDay } from "../src/index";

const day = (date: string, query: string, impressions: number, position: number, clicks = 0): QueryDay => ({ date, query, clicks, impressions, positionImpressions: impressions * position });
const END = "2026-03-14";
/** 14 days of one query: positions `before` for the first week, `after` for the second. */
const series = (query: string, before: number, after: number, impressions = 5) =>
  Array.from({ length: 14 }, (_, i) => day(addDays(END, -13 + i), query, impressions, i < 7 ? before : after));

describe("movement windows", () => {
  it("are two adjacent windows ending on the last day", () => {
    expect(movementWindows(END)).toEqual({ current: { from: "2026-03-08", to: END }, previous: { from: "2026-03-01", to: "2026-03-07" } });
  });
});

describe("detectMovements", () => {
  it("flags drops and gains of at least the threshold, with enough impressions in both windows", () => {
    const rows = [
      ...series("dropped", 4, 9), // +5
      ...series("gained", 12, 6), // -6
      ...series("exactly three", 5, 8), // +3 counts
      ...series("small move", 5, 7.9), // +2.9 does not
      ...series("too few", 3, 15, 2), // 14 impressions per window
      // Enough impressions now, but only 14 the week before: a position from so few impressions is not a baseline.
      ...series("thin baseline", 2, 15).map((d, i) => (i < 7 ? { ...d, impressions: 2, positionImpressions: 4 } : d)),
    ];
    const m = detectMovements(rows, END);
    expect(m.map((x) => [x.query, x.kind, Math.round(x.change * 10) / 10])).toEqual([["gained", "gain", -6], ["dropped", "drop", 5], ["exactly three", "drop", 3]]);
    expect(m[1]).toMatchObject({ previous: { position: 4, impressions: 35 }, current: { position: 9, impressions: 35 } });
  });

  it("weights position by impressions and ignores days outside both windows", () => {
    const rows = [
      day("2026-03-01", "q", 90, 2), day("2026-03-02", "q", 10, 12), // previous: (180 + 120) / 100 = 3
      day("2026-03-10", "q", 10, 2), day("2026-03-11", "q", 30, 10), // current: (20 + 300) / 40 = 8
      day("2026-02-01", "q", 1000, 50), // outside
    ];
    const [m] = detectMovements(rows, END);
    expect(m).toMatchObject({ query: "q", change: 5, previous: { position: 3 }, current: { position: 8 } });
    expect(detectMovements(rows, END, { threshold: 6 })).toEqual([]);
    expect(detectMovements(rows, END, { minImpressions: 41 })).toEqual([]);
  });
});

describe("positionHistory", () => {
  it("returns one point per day, with no position on days without impressions", () => {
    const h = positionHistory([day("2026-03-02", "q", 10, 4, 1), day("2026-03-02", "q", 30, 8), day("2026-03-02", "other", 5, 1)], "q", "2026-03-01", "2026-03-03");
    expect(h).toEqual([
      { date: "2026-03-01", clicks: 0, impressions: 0, position: null },
      { date: "2026-03-02", clicks: 1, impressions: 40, position: 7 },
      { date: "2026-03-03", clicks: 0, impressions: 0, position: null },
    ]);
  });
});
