/**
 * ConversionPilot end to end on the database: the public collection endpoint (through the web
 * app's route handlers), tracking settings, goals, funnels, experiments with the statistical test,
 * retention and workspace isolation.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { assignVariant, TRACKING_SCRIPT } from "@sitesense/conversion-pilot";
import {
  addExperiment, addFunnel, addGoal, collect, enableTracking, experimentReport, funnelReport, startExperiment, stopExperiment, updateTrackingSettings,
} from "@sitesense/conversion-pilot/ingest";
import { tick } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "../../../tests/helpers";

const g = globalThis as unknown as { __sitesenseDb?: Promise<repo.DbHandle> };
let h: repo.DbHandle;
let route: typeof import("@/app/api/collect/route");
let scriptRoute: typeof import("@/app/api/collect/script.js/route");

beforeAll(async () => {
  h = await freshDb();
  g.__sitesenseDb = Promise.resolve(h);
  route = await import("@/app/api/collect/route");
  scriptRoute = await import("@/app/api/collect/script.js/route");
});
afterAll(async () => {
  g.__sitesenseDb = undefined;
  await h.close();
});

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const ORIGIN = "https://shop.example";
let ipCounter = 0;
const nextIp = () => `203.0.113.${(++ipCounter % 250) + 1}`;

function post(body: unknown, o: { origin?: string | null; ua?: string; headers?: Record<string, string>; ip?: string; raw?: BodyInit } = {}) {
  const headers: Record<string, string> = { "content-type": "text/plain", "user-agent": o.ua ?? UA, "x-forwarded-for": o.ip ?? nextIp(), ...o.headers };
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  return new Request("http://sitesense.test/api/collect", { method: "POST", headers, body: o.raw ?? JSON.stringify(body), ...(o.raw instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit);
}

async function setup(identity: "none" | "session" | "local" = "none", origin = ORIGIN) {
  const s = await seedWorkspace(h);
  const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${origin}/` });
  const site = await enableTracking(h.db, s.workspace.id, w.id, s.user.id);
  if (identity !== "none") expect((await updateTrackingSettings(h.db, s.workspace.id, site.id, { enabled: true, identity, origins: origin, retentionDays: 180 })).ok).toBe(true);
  return { s, w, site: (await repo.getConversionSite(h.db, s.workspace.id, w.id))! };
}

const eventsOf = (siteId: string) => h.db.select().from(repo.schema.conversionEvents).where(eq(repo.schema.conversionEvents.siteId, siteId));

describe("tracking script route", () => {
  it("serves the script as JavaScript that any website may load", async () => {
    const res = scriptRoute.GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe(TRACKING_SCRIPT);
    expect(TRACKING_SCRIPT.length).toBeLessThan(4096);
    expect(TRACKING_SCRIPT).not.toMatch(/document\.cookie|userAgent|screen\.|canvas|plugins|hardwareConcurrency|deviceMemory/);
  });
});

describe("collection endpoint", () => {
  it("stores a pageview from an allowed origin, answers with CORS for that origin only, and stores no address", async () => {
    const { site } = await setup();
    const ip = "198.51.100.77";
    const res = await route.POST(post({ k: site.siteKey, t: "pageview", u: "/pricing", r: "news.example", v: "0123456789abcdef" }, { ip }));
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("vary")).toBe("Origin");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    const rows = await eventsOf(site.id);
    expect(rows).toHaveLength(1);
    // Identity "none": the visitor id the client sent is dropped.
    expect(rows[0]).toMatchObject({ type: "pageview", path: "/pricing", referrerHost: "news.example", visitorId: null, name: null });
    expect(Object.keys(rows[0]!).sort()).toEqual(["id", "name", "path", "receivedAt", "referrerHost", "siteId", "type", "visitorId", "workspaceId"]);
    const dump = JSON.stringify(await h.db.execute("SELECT * FROM conversion_events"));
    expect(dump).not.toContain(ip);
    const limits = JSON.stringify(await h.db.execute("SELECT * FROM rate_limits"));
    expect(limits).not.toContain(ip);
  });

  it("refuses other origins and requests without one, without CORS headers and without storing", async () => {
    const { site } = await setup();
    for (const origin of ["https://evil.example", "https://shop.example.evil.example", "http://shop.example", null]) {
      const res = await route.POST(post({ k: site.siteKey, t: "pageview", u: "/" }, { origin }));
      expect(res.status, String(origin)).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(await eventsOf(site.id)).toHaveLength(0);
  });

  it("drops Do Not Track, Global Privacy Control and automated clients without storing", async () => {
    const { site } = await setup();
    const body = { k: site.siteKey, t: "pageview", u: "/" };
    const variants: Array<{ headers?: Record<string, string>; ua?: string }> = [{ headers: { dnt: "1" } }, { headers: { "sec-gpc": "1" } }, { ua: "Googlebot/2.1 (+http://www.google.com/bot.html)" }, { ua: "" }, { ua: "Mozilla/5.0 HeadlessChrome/131.0" }];
    for (const o of variants) {
      const res = await route.POST(post(body, o));
      expect(res.status, JSON.stringify(o)).toBe(204);
      expect(res.headers.get("x-sitesense-dropped")).toBeTruthy();
    }
    expect(await eventsOf(site.id)).toHaveLength(0);
    expect((await route.POST(post(body))).status).toBe(204);
    expect(await eventsOf(site.id)).toHaveLength(1);
  });

  it("limits payload size, whether declared or streamed", async () => {
    const { site } = await setup();
    const big = JSON.stringify({ k: site.siteKey, t: "event", u: "/", n: "x", pad: "y".repeat(3000) });
    expect((await route.POST(post(null, { raw: big }))).status).toBe(413);
    const enc = new TextEncoder().encode(big);
    const stream = new ReadableStream({ start(c) { c.enqueue(enc.slice(0, 1500)); c.enqueue(enc.slice(1500)); c.close(); } });
    expect((await route.POST(post(null, { raw: stream }))).status).toBe(413);
    expect(await eventsOf(site.id)).toHaveLength(0);
  });

  it("refuses unknown keys, disabled sites and malformed payloads", async () => {
    const { s, site } = await setup();
    expect((await route.POST(post({ k: "unknownunknownunknown0", t: "pageview", u: "/" }))).status).toBe(404);
    expect((await route.POST(post({ k: site.siteKey, t: "pageview", u: "https://shop.example/x" }))).status).toBe(400);
    expect((await route.POST(post(null, { raw: "{" }))).status).toBe(400);
    await updateTrackingSettings(h.db, s.workspace.id, site.id, { enabled: false, identity: "none", origins: ORIGIN, retentionDays: 30 });
    expect((await route.POST(post({ k: site.siteKey, t: "pageview", u: "/" }))).status).toBe(404);
    expect(await eventsOf(site.id)).toHaveLength(0);
  });

  it("rate limits per address and per site in the shared database limiter", async () => {
    const { site } = await setup();
    const limits = { perAddress: { limit: 3, windowMs: 60_000 }, perSite: { limit: 5, windowMs: 60_000 } };
    const ip = "192.0.2.10";
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await collect(h.db, post({ k: site.siteKey, t: "pageview", u: `/a${i}` }), { ip, limits })).status);
    expect(statuses).toEqual([204, 204, 204, 429]);
    const other: number[] = [];
    for (let i = 0; i < 4; i++) other.push((await collect(h.db, post({ k: site.siteKey, t: "pageview", u: `/b${i}` }), { ip: `192.0.2.${20 + i}`, limits })).status);
    // 3 stored before, so the site's limit of 5 leaves room for 2 more.
    expect(other).toEqual([204, 204, 429, 429]);
    const limited = await collect(h.db, post({ k: site.siteKey, t: "pageview", u: "/c" }), { ip: "192.0.2.99", limits });
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await eventsOf(site.id)).toHaveLength(5);
  });

  it("answers CORS preflights only for origins some enabled site accepts", async () => {
    await setup("none", "https://preflight.example");
    const ok = await route.OPTIONS(new Request("http://sitesense.test/api/collect", { method: "OPTIONS", headers: { origin: "https://preflight.example", "access-control-request-method": "POST" } }));
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://preflight.example");
    expect(ok.headers.get("access-control-allow-methods")).toBe("POST");
    const no = await route.OPTIONS(new Request("http://sitesense.test/api/collect", { method: "OPTIONS", headers: { origin: "https://nobody.example" } }));
    expect(no.status).toBe(403);
    expect(no.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("settings", () => {
  it("validates origins, identity and retention and keeps the site's own origin by default", async () => {
    const { s, site } = await setup();
    expect(site.allowedOrigins).toEqual([ORIGIN]);
    expect(site.identity).toBe("none");
    const bad = await updateTrackingSettings(h.db, s.workspace.id, site.id, { enabled: true, identity: "everything", origins: "shop.example\nhttps://ok.example/path", retentionDays: 0 });
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("unexpected");
    expect(bad.error).toMatch(/identified/);
    expect(bad.error).toMatch(/"shop.example" is not an origin/);
    expect(bad.error).toMatch(/between 1 and 730 days/);
    expect((await updateTrackingSettings(h.db, s.workspace.id, site.id, { enabled: true, identity: "session", origins: "https://Shop.example/\nhttps://www.shop.example", retentionDays: 90 })).ok).toBe(true);
    expect(await repo.getConversionSite(h.db, s.workspace.id, site.websiteId)).toMatchObject({ identity: "session", allowedOrigins: ["https://shop.example", "https://www.shop.example"], retentionDays: 90 });
    const audits = (await repo.listAuditEvents(h.db, s.workspace.id)).map((a) => a.action);
    expect(audits).toEqual(expect.arrayContaining(["conversion.enable", "conversion.configure"]));
  });
});

describe("goals, funnels and reports", () => {
  it("counts goals and funnel steps from stored events", async () => {
    const { s, site } = await setup("session");
    const send = (v: string, t: string, u: string, n?: string) => route.POST(post({ k: site.siteKey, t, u, v, ...(n ? { n } : {}) }));
    for (const v of ["aaaaaaaa01", "aaaaaaaa02", "aaaaaaaa03"]) await send(v, "pageview", "/");
    for (const v of ["aaaaaaaa01", "aaaaaaaa02"]) await send(v, "pageview", "/pricing");
    await send("aaaaaaaa01", "event", "/pricing", "signup");
    await send("aaaaaaaa03", "event", "/", "signup"); // signed up without seeing pricing
    const goal = await addGoal(h.db, s.workspace.id, site.id, { name: "Sign-ups", kind: "event", match: "signup" });
    const prefix = await addGoal(h.db, s.workspace.id, site.id, { name: "Pricing", kind: "path", match: "/pri*" });
    expect(goal.ok && prefix.ok).toBe(true);
    const period = { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 60_000) };
    const counts = await repo.goalCounts(h.db, s.workspace.id, site.id, await repo.listGoals(h.db, s.workspace.id, site.id), period);
    expect(counts.map((c) => [c.goal.name, c.conversions, c.visitors])).toEqual([["Sign-ups", 2, 2], ["Pricing", 2, 2]]);
    const f = await addFunnel(h.db, s.workspace.id, site.id, { name: "Signup", steps: [{ kind: "path", match: "/" }, { kind: "path", match: "/pricing" }, { kind: "event", match: "signup" }, { kind: "path", match: "" }] });
    if (!f.ok) throw new Error(f.error);
    const r = await funnelReport(h.db, s.workspace.id, f.funnel, period);
    expect(r.steps.map((x) => x.visitors)).toEqual([3, 2, 1]);
    expect(r.truncated).toBe(false);
    const ov = await repo.conversionOverview(h.db, s.workspace.id, site.id, period);
    expect(ov).toMatchObject({ pageviews: 5, events: 2, visitors: 3 });
    expect(ov.pages[0]).toEqual({ path: "/", n: 3 });
    expect((await addFunnel(h.db, s.workspace.id, site.id, { name: "One", steps: [{ kind: "path", match: "/" }] })).ok).toBe(false);
    // A LIKE wildcard in a path goal is matched literally.
    await send("aaaaaaaa04", "pageview", "/a_c");
    await send("aaaaaaaa04", "pageview", "/abc");
    const lit = await addGoal(h.db, s.workspace.id, site.id, { name: "Literal", kind: "path", match: "/a_*" });
    if (!lit.ok) throw new Error(lit.error);
    expect((await repo.goalCounts(h.db, s.workspace.id, site.id, [lit.goal], period))[0]!.conversions).toBe(1);
  });
});

describe("experiments", () => {
  it("needs a visitor identity and room in the experiments budget", async () => {
    const { s, site } = await setup("none");
    const goal = await addGoal(h.db, s.workspace.id, site.id, { name: "Buy", kind: "path", match: "/thanks" });
    if (!goal.ok) throw new Error(goal.error);
    const mk = async (key: string) => {
      const r = await addExperiment(h.db, s.workspace.id, site.id, { key, name: key, variantA: "control", variantB: "b", goalId: goal.goal.id }, s.user.id);
      if (!r.ok) throw new Error(r.error);
      return r.experiment;
    };
    const e1 = await mk("one");
    await expect(startExperiment(h.db, s.workspace.id, e1.id)).rejects.toThrow(/session or local/);
    await updateTrackingSettings(h.db, s.workspace.id, site.id, { enabled: true, identity: "local", origins: ORIGIN, retentionDays: 180 });
    const e2 = await mk("two");
    const e3 = await mk("three");
    await startExperiment(h.db, s.workspace.id, e1.id);
    await startExperiment(h.db, s.workspace.id, e2.id);
    // The default experiments budget is 2 running at once.
    await expect(startExperiment(h.db, s.workspace.id, e3.id)).rejects.toThrow(/allows 2 running at once/);
    await stopExperiment(h.db, s.workspace.id, e1.id);
    await startExperiment(h.db, s.workspace.id, e3.id);
    await expect(startExperiment(h.db, s.workspace.id, e1.id)).rejects.toThrow(/Only a draft/);
    expect((await addExperiment(h.db, s.workspace.id, site.id, { key: "two", name: "dup", variantA: "a", variantB: "b", goalId: goal.goal.id })).ok).toBe(false);
    expect((await addExperiment(h.db, s.workspace.id, site.id, { key: "Bad Key", name: "x", variantA: "a", variantB: "b", goalId: goal.goal.id })).ok).toBe(false);
    expect((await addExperiment(h.db, s.workspace.id, site.id, { key: "same", name: "x", variantA: "a", variantB: "a", goalId: goal.goal.id })).ok).toBe(false);
  });

  it("records server-checked exposures and counts only conversions after exposure", async () => {
    const { s, site } = await setup("session");
    const goal = await addGoal(h.db, s.workspace.id, site.id, { name: "Buy", kind: "path", match: "/thanks" });
    if (!goal.ok) throw new Error(goal.error);
    const created = await addExperiment(h.db, s.workspace.id, site.id, { key: "hero", name: "Hero", variantA: "control", variantB: "bold", goalId: goal.goal.id });
    if (!created.ok) throw new Error(created.error);
    const exp = created.experiment;
    const vid = "bbbbbbbb0001";
    const right = assignVariant("hero", vid, ["control", "bold"]);
    const wrong = right === "control" ? "bold" : "control";
    // Not running yet.
    expect((await route.POST(post({ k: site.siteKey, t: "exposure", u: "/", x: "hero", n: right, v: vid }))).status).toBe(404);
    await startExperiment(h.db, s.workspace.id, exp.id);
    expect((await route.POST(post({ k: site.siteKey, t: "exposure", u: "/", x: "hero", n: wrong, v: vid }))).status).toBe(400);
    expect((await route.POST(post({ k: site.siteKey, t: "exposure", u: "/", x: "hero", n: right }))).status).toBe(400);
    // A conversion before the exposure does not count for the experiment.
    await route.POST(post({ k: site.siteKey, t: "pageview", u: "/thanks", v: vid }));
    await new Promise((r) => setTimeout(r, 5));
    expect((await route.POST(post({ k: site.siteKey, t: "exposure", u: "/", x: "hero", n: right, v: vid }))).status).toBe(204);
    expect((await route.POST(post({ k: site.siteKey, t: "exposure", u: "/", x: "hero", n: right, v: vid }))).status).toBe(204);
    let rep = (await experimentReport(h.db, s.workspace.id, exp.id))!;
    expect(rep.counts.find((c) => c.variant === right)).toEqual({ variant: right, exposures: 1, conversions: 0 });
    await new Promise((r) => setTimeout(r, 5));
    await route.POST(post({ k: site.siteKey, t: "pageview", u: "/thanks", v: vid }));
    rep = (await experimentReport(h.db, s.workspace.id, exp.id))!;
    expect(rep.counts.find((c) => c.variant === right)).toEqual({ variant: right, exposures: 1, conversions: 1 });
    expect(rep.test.state).toBe("not-enough-data");
  });

  it("reports a significant difference only from enough stored exposures", async () => {
    const { s, site } = await setup("local");
    const goal = await addGoal(h.db, s.workspace.id, site.id, { name: "Buy", kind: "event", match: "buy" });
    if (!goal.ok) throw new Error(goal.error);
    const created = await addExperiment(h.db, s.workspace.id, site.id, { key: "price", name: "Price", variantA: "control", variantB: "cheap", goalId: goal.goal.id });
    if (!created.ok) throw new Error(created.error);
    await startExperiment(h.db, s.workspace.id, created.experiment.id);
    // 1000 visitors per variant: 200 vs 250 conversions (the reference case in the unit tests).
    const want = { control: { n: 0, x: 0, maxX: 200 }, cheap: { n: 0, x: 0, maxX: 250 } };
    const past = new Date(Date.now() - 3600_000);
    const exposures: Array<typeof repo.schema.experimentExposures.$inferInsert> = [];
    const events: Array<typeof repo.schema.conversionEvents.$inferInsert> = [];
    for (let i = 0; want.control.n < 1000 || want.cheap.n < 1000; i++) {
      const vid = `vis${i.toString().padStart(8, "0")}`;
      const v = assignVariant("price", vid, ["control", "cheap"]) as "control" | "cheap";
      const w = want[v];
      if (w.n >= 1000) continue;
      w.n++;
      exposures.push({ workspaceId: s.workspace.id, experimentId: created.experiment.id, visitorId: vid, variant: v, firstSeenAt: past });
      if (w.x < w.maxX) { w.x++; events.push({ workspaceId: s.workspace.id, siteId: site.id, type: "event", name: "buy", path: "/", visitorId: vid }); }
    }
    for (let i = 0; i < exposures.length; i += 500) await h.db.insert(repo.schema.experimentExposures).values(exposures.slice(i, i + 500));
    for (let i = 0; i < events.length; i += 500) await h.db.insert(repo.schema.conversionEvents).values(events.slice(i, i + 500));
    const rep = (await experimentReport(h.db, s.workspace.id, created.experiment.id))!;
    expect(rep.counts).toEqual([{ variant: "control", exposures: 1000, conversions: 200 }, { variant: "cheap", exposures: 1000, conversions: 250 }]);
    expect(rep.test.state).toBe("significant");
    if (rep.test.state === "not-enough-data") throw new Error("unexpected");
    expect(rep.test.pValue).toBeCloseTo(0.0074196, 5);
  });
});

describe("retention and isolation", () => {
  it("deletes events and exposures older than the site's retention, on the scheduler tick", async () => {
    const { s, site } = await setup("session");
    await updateTrackingSettings(h.db, s.workspace.id, site.id, { enabled: true, identity: "session", origins: ORIGIN, retentionDays: 30 });
    const old = new Date(Date.now() - 31 * 86_400_000);
    const recent = new Date(Date.now() - 29 * 86_400_000);
    await h.db.insert(repo.schema.conversionEvents).values([
      { workspaceId: s.workspace.id, siteId: site.id, type: "pageview", path: "/old", receivedAt: old },
      { workspaceId: s.workspace.id, siteId: site.id, type: "pageview", path: "/recent", receivedAt: recent },
    ]);
    const goal = await addGoal(h.db, s.workspace.id, site.id, { name: "g", kind: "path", match: "/x" });
    if (!goal.ok) throw new Error(goal.error);
    const e = await addExperiment(h.db, s.workspace.id, site.id, { key: "ret", name: "r", variantA: "a", variantB: "b", goalId: goal.goal.id });
    if (!e.ok) throw new Error(e.error);
    await h.db.insert(repo.schema.experimentExposures).values([
      { workspaceId: s.workspace.id, experimentId: e.experiment.id, visitorId: "oldvisitor", variant: "a", firstSeenAt: old },
      { workspaceId: s.workspace.id, experimentId: e.experiment.id, visitorId: "newvisitor", variant: "a", firstSeenAt: recent },
    ]);
    await tick(h.db);
    expect((await eventsOf(site.id)).map((r) => r.path)).toEqual(["/recent"]);
    const left = await h.db.select().from(repo.schema.experimentExposures).where(eq(repo.schema.experimentExposures.experimentId, e.experiment.id));
    expect(left.map((x) => x.visitorId)).toEqual(["newvisitor"]);
  });

  it("keeps one workspace's tracking data away from another", async () => {
    const A = await setup("session");
    const B = await setup("session");
    await route.POST(post({ k: A.site.siteKey, t: "pageview", u: "/a", v: "cccccccc01" }));
    const goal = await addGoal(h.db, A.s.workspace.id, A.site.id, { name: "g", kind: "path", match: "/a" });
    if (!goal.ok) throw new Error(goal.error);
    const e = await addExperiment(h.db, A.s.workspace.id, A.site.id, { key: "iso", name: "i", variantA: "a", variantB: "b", goalId: goal.goal.id });
    if (!e.ok) throw new Error(e.error);
    const ws = B.s.workspace.id;
    expect(await repo.getConversionSite(h.db, ws, A.w.id)).toBeNull();
    expect(await repo.listGoals(h.db, ws, A.site.id)).toEqual([]);
    expect(await repo.getExperiment(h.db, ws, e.experiment.id)).toBeNull();
    expect(await repo.deleteGoal(h.db, ws, goal.goal.id)).toBe(false);
    expect(await repo.updateConversionSite(h.db, ws, A.site.id, { enabled: false })).toBe(false);
    expect(await repo.purgeConversionSite(h.db, ws, A.site.id)).toBe(0);
    expect((await repo.conversionOverview(h.db, ws, A.site.id, { from: new Date(0), to: new Date(Date.now() + 60_000) })).pageviews).toBe(0);
    await expect(addGoal(h.db, ws, A.site.id, { name: "x", kind: "path", match: "/" })).rejects.toThrow(/not found/);
    await expect(startExperiment(h.db, ws, e.experiment.id)).rejects.toThrow(/not found/);
    expect(await experimentReport(h.db, ws, e.experiment.id)).toBeNull();
    // B's origin may not post with A's key.
    expect((await route.POST(post({ k: A.site.siteKey, t: "pageview", u: "/" }, { origin: "https://other.example" }))).status).toBe(403);
    expect(await repo.purgeConversionSite(h.db, A.s.workspace.id, A.site.id)).toBe(1);
    const still = await h.db.select().from(repo.schema.conversionSites).where(and(eq(repo.schema.conversionSites.id, A.site.id)));
    expect(still).toHaveLength(1);
  });
});
