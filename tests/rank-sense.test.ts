/** RankSense over stored Search Console rows: drop detection, notifications, and the policy migration. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { checkRankMovements } from "@sitesense/autopilot";
import { addDays } from "@sitesense/rank-sense";
import { MIGRATIONS } from "../packages/database/src/migrations.generated";
import { freshDb, seedWorkspace } from "./helpers";

const KEY = "rank-sense-test-secret-key-0123456789abcdef";
let h: repo.DbHandle;
beforeAll(async () => { h = await freshDb(); });
afterAll(async () => { await h.close(); });

async function siteWithRows(days: number, end: string, position: (daysAgo: number) => number, query = "robots txt", impressions = 5) {
  const s = await seedWorkspace(h);
  const site = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://rank.example.test/" });
  const conn = await repo.createIntegration(h.db, s.workspace.id, { provider: "google-search-console", label: "gsc", config: { siteUrl: "sc-domain:rank.example.test", websiteId: site.id } }, KEY);
  const rows: repo.GscRowInput[] = Array.from({ length: days }, (_, i) => ({ date: addDays(end, -i), query, page: "https://rank.example.test/robots", clicks: 0, impressions, ctr: 0, position: position(i) }));
  await repo.upsertGscRows(h.db, s.workspace.id, { integrationId: conn.id, websiteId: site.id, siteUrl: "sc-domain:rank.example.test", syncId: crypto.randomUUID(), fetchedAt: new Date() }, rows);
  return { s, site };
}

describe("checkRankMovements", () => {
  it("notifies once per website and week when a query drops, through notify and webhooks", async () => {
    const { s, site } = await siteWithRows(14, "2026-03-14", (ago) => (ago < 7 ? 15 : 3)); // 3 -> 15: +12, high
    const { webhook } = await repo.createWebhook(h.db, s.workspace.id, { url: "http://127.0.0.1:9/hook", events: ["notification.rank"], allowPrivateNetwork: true }, KEY);
    const r = await checkRankMovements(h.db, s.workspace.id, site.id);
    expect(r).toMatchObject({ end: "2026-03-14", notified: true });
    expect(r.drops.map((d) => [d.query, d.change])).toEqual([["robots txt", 12]]);
    const [n] = await repo.listNotifications(h.db, s.workspace.id);
    expect(n).toMatchObject({ kind: "rank", severity: "high", title: "1 query dropped in Google for rank.example.test", dedupeKey: `rank:${site.id}:2026-03-14` });
    expect(n!.body).toBe('Average position in Google Search Console, 2026-03-08 to 2026-03-14 compared with 2026-03-01 to 2026-03-07: "robots txt": 3.0 → 15.0.');
    const deliveries = await h.db.select().from(repo.schema.webhookDeliveries).where(eq(repo.schema.webhookDeliveries.webhookId, webhook.id));
    expect(deliveries.map((d) => [d.event, (d.payload as { data: { kind: string } }).data.kind])).toEqual([["notification.rank", "rank"]]);

    // Days later (past notify()'s one-day window) the same week is still not notified again.
    await h.db.update(repo.schema.notifications).set({ createdAt: new Date(Date.now() - 5 * 86_400_000) }).where(eq(repo.schema.notifications.workspaceId, s.workspace.id));
    expect(await checkRankMovements(h.db, s.workspace.id, site.id)).toMatchObject({ notified: false, reason: "Already notified for this week" });
    expect(await repo.listNotifications(h.db, s.workspace.id)).toHaveLength(1);
  });

  it("stays quiet without two fully synced weeks, for gains, and for small moves", async () => {
    const short = await siteWithRows(13, "2026-03-14", (ago) => (ago < 7 ? 15 : 3));
    expect(await checkRankMovements(h.db, short.s.workspace.id, short.site.id)).toMatchObject({ notified: false, drops: [], reason: "Needs data from 2026-03-01; the first synced day is 2026-03-02" });
    const gain = await siteWithRows(14, "2026-03-14", (ago) => (ago < 7 ? 3 : 15));
    const g = await checkRankMovements(h.db, gain.s.workspace.id, gain.site.id);
    expect([g.notified, g.drops.length, g.gains.length]).toEqual([false, 0, 1]);
    const small = await siteWithRows(14, "2026-03-14", (ago) => (ago < 7 ? 5.9 : 3));
    expect((await checkRankMovements(h.db, small.s.workspace.id, small.site.id)).drops).toEqual([]);
    for (const x of [short, gain, small]) expect(await repo.listNotifications(h.db, x.s.workspace.id)).toEqual([]);
  });
});

describe("gsc.sync default policy rule", () => {
  it("is created for new workspaces, and the migration adds it to older ones without touching an admin's rule", async () => {
    const rule = (ws: string) => h.db.select().from(repo.schema.policyRules).where(and(eq(repo.schema.policyRules.workspaceId, ws), eq(repo.schema.policyRules.actionType, "gsc.sync")));
    const fresh = await seedWorkspace(h);
    expect((await rule(fresh.workspace.id)).map((r) => [r.effect, r.maxRisk])).toEqual([["allow", "low"]]);

    const old = await seedWorkspace(h);
    const custom = await seedWorkspace(h);
    await h.db.delete(repo.schema.policyRules).where(and(eq(repo.schema.policyRules.workspaceId, old.workspace.id), eq(repo.schema.policyRules.actionType, "gsc.sync")));
    await h.db.update(repo.schema.policyRules).set({ effect: "require_approval" }).where(and(eq(repo.schema.policyRules.workspaceId, custom.workspace.id), eq(repo.schema.policyRules.actionType, "gsc.sync")));
    const migration = MIGRATIONS.find((m) => m.name === "0009_gsc_sync_policy.sql")!;
    await h.db.execute(sql.raw(migration.sql));
    await h.db.execute(sql.raw(migration.sql)); // idempotent
    expect((await rule(old.workspace.id)).map((r) => [r.effect, r.maxRisk])).toEqual([["allow", "low"]]);
    expect((await rule(custom.workspace.id)).map((r) => r.effect)).toEqual(["require_approval"]);
    expect(await rule(fresh.workspace.id)).toHaveLength(1);
  });
});
