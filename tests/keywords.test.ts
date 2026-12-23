/** KeywordBrain report over stored Search Console rows: periods, coverage, comparisons and isolation. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as repo from "@sitesense/database";
import { addDays } from "@sitesense/keyword-brain";
import { keywordReport } from "@sitesense/keyword-brain/report";
import { freshDb, seedWorkspace } from "./helpers";

const KEY = "keywords-test-secret-key-0123456789abcdef";
let h: repo.DbHandle;
beforeAll(async () => { h = await freshDb(); });
afterAll(async () => { await h.close(); });

async function setup() {
  const s = await seedWorkspace(h);
  const site = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://example.test/" });
  const conn = await repo.createIntegration(h.db, s.workspace.id, { provider: "google-search-console", label: "gsc", config: { siteUrl: "sc-domain:example.test", websiteId: site.id } }, KEY);
  const put = (rows: repo.GscRowInput[]) => repo.upsertGscRows(h.db, s.workspace.id, { integrationId: conn.id, websiteId: site.id, siteUrl: "sc-domain:example.test", syncId: crypto.randomUUID(), fetchedAt: new Date("2026-03-31T00:00:00Z") }, rows);
  return { s, site, put };
}
const row = (date: string, query: string, page: string, clicks: number, impressions: number, position: number): repo.GscRowInput => ({ date, query, page, clicks, impressions, ctr: impressions ? clicks / impressions : 0, position });

describe("keyword report", () => {
  it("is null without data, and ends on the latest stored day", async () => {
    const { s, site, put } = await setup();
    expect(await keywordReport(h.db, s.workspace.id, site.id, 28)).toBeNull();
    await put([row("2026-03-20", "seo audit", "https://example.test/a", 3, 30, 9)]);
    const r = (await keywordReport(h.db, s.workspace.id, site.id, 7))!;
    expect(r.current).toEqual({ from: "2026-03-14", to: "2026-03-20", complete: false });
    expect(r.previous).toBeNull();
    expect(r.totals.previous).toBeNull();
    expect(r.properties).toEqual(["sc-domain:example.test"]);
    expect(r.striking.map((q) => q.key)).toEqual(["seo audit"]);
  });

  it("aggregates days, compares with a fully covered previous period, and finds competing pages", async () => {
    const { s, site, put } = await setup();
    const end = "2026-03-28";
    const rows: repo.GscRowInput[] = [];
    for (let i = 0; i < 14; i++) {
      const d = addDays(end, -i);
      const current = i < 7;
      rows.push(row(d, "pricing", "https://example.test/pricing", current ? 4 : 2, 40, current ? 3 : 5));
      rows.push(row(d, "pricing", "https://example.test/plans", 0, 10, 12));
      if (current) rows.push(row(d, "robots guide", "https://example.test/robots", 0, 5, 14));
    }
    await put(rows);
    const r = (await keywordReport(h.db, s.workspace.id, site.id, 7))!;
    expect(r.current).toEqual({ from: "2026-03-22", to: end, complete: true });
    expect(r.previous).toEqual({ from: "2026-03-15", to: "2026-03-21" });
    expect(r.totals.current).toMatchObject({ clicks: 28, impressions: 385 });
    expect(r.totals.previous).toMatchObject({ clicks: 14, impressions: 350 });
    const pricing = r.queries.find((q) => q.key === "pricing")!;
    expect(pricing).toMatchObject({ clicksDelta: 14, impressionsDelta: 0, status: "both" });
    expect(pricing.current!.position).toBeCloseTo((3 * 280 + 12 * 70) / 350, 6);
    expect(pricing.positionDelta).toBeCloseTo((3 * 280 + 12 * 70) / 350 - (5 * 280 + 12 * 70) / 350, 6);
    expect(r.queries.find((q) => q.key === "robots guide")).toMatchObject({ status: "new" });
    expect(r.striking.map((q) => q.key)).toEqual(["robots guide"]);
    expect(r.cannibal.map((c) => [c.query, c.pages.map((p) => p.key)])).toEqual([["pricing", ["https://example.test/pricing", "https://example.test/plans"]]]);
    expect(r.daily).toHaveLength(7);
    expect(r.daily[0]).toMatchObject({ date: "2026-03-22", clicks: 4, impressions: 55 });

    const other = await seedWorkspace(h);
    expect(await keywordReport(h.db, other.workspace.id, site.id, 7)).toBeNull();
  });
});
