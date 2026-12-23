/**
 * Google Search Console: OAuth 2.0 + PKCE connection, token refresh, property choice, health, revoke,
 * and the gsc.sync operation on the Execution Fabric. Runs against tests/fixtures/google-mock.ts, a
 * local mock of Google's documented endpoints. Nothing here talks to Google.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import {
  checkHealth, configureSearchConsoleForTests, connectProvider, getProvider, GSC_SCOPE, revokeConnection, searchConsoleSetup,
  selectSearchConsoleProperty, startSearchConsoleAuthorization, type ProviderContext,
} from "@sitesense/integrations";
import { addDays, checkRankMovements, gscTuning, pacificToday, propose, runOnce, tick } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "./helpers";
import { startGoogleMock, type GoogleMock, type MockRow } from "./fixtures/google-mock";

const KEY = "search-console-test-secret-key-0123456789abcdef";
const SITE = "sc-domain:example.test";
const REDIRECT = "https://sitesense.example.test/api/oauth/google-search-console/callback";
let h: repo.DbHandle;
let g: GoogleMock;
const prevKey = process.env.SITESENSE_SECRET_KEY;
const tuning = { ...gscTuning };

beforeAll(async () => {
  h = await freshDb();
  g = await startGoogleMock();
  process.env.SITESENSE_SECRET_KEY = KEY;
});
afterAll(async () => {
  configureSearchConsoleForTests(null);
  if (prevKey === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = prevKey;
  await g.close();
  await h.close();
});
afterEach(() => {
  Object.assign(gscTuning, tuning);
  g.quotaErrors = 0; g.grantScope = null; g.omitRefreshToken = false; g.accessTokenLifetimeSec = 3599;
});

const useMock = () => configureSearchConsoleForTests({ client: g.client, redirectUri: REDIRECT, endpoints: g.endpoints });
const ctxFor = (s: Awaited<ReturnType<typeof seedWorkspace>>): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: KEY });
const owner = (id: string) => ({ kind: "user" as const, id, role: "owner" as const });
const drain = async () => {
  for (let i = 0; i < 5; i++) {
    while (await runOnce(h.db, "gsc-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.status, "queued"));
  }
};

/** Runs the whole browser round trip against the mock and returns the new connection id. */
async function connect(s: Awaited<ReturnType<typeof seedWorkspace>>, websiteId?: string) {
  const url = await startSearchConsoleAuthorization(ctxFor(s), { websiteId });
  const back = await g.consent(url);
  const r = await connectProvider(ctxFor(s), "google-search-console", { code: back.searchParams.get("code"), state: back.searchParams.get("state") });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return { id: r.connection.id, back };
}

const day = (n: number) => addDays(pacificToday(), -n);
const rows = (n: number, d = day(5)): MockRow[] => Array.from({ length: n }, (_, i) => ({ date: d, query: `query ${i}`, page: `https://example.test/p${i}`, clicks: i, impressions: 10 * (i + 1), ctr: i / (10 * (i + 1)), position: 1.5 + i }));

describe("Search Console without a Google OAuth client", () => {
  it("says what is missing and refuses to start, and is not listed as planned", async () => {
    configureSearchConsoleForTests(null);
    const setup = searchConsoleSetup({});
    expect(setup.missing).toEqual(["SITESENSE_GOOGLE_CLIENT_ID", "SITESENSE_GOOGLE_CLIENT_SECRET", "SITESENSE_PUBLIC_URL"]);
    expect(setup.client).toBeNull();
    const ready = searchConsoleSetup({ SITESENSE_GOOGLE_CLIENT_ID: "id", SITESENSE_GOOGLE_CLIENT_SECRET: "s", SITESENSE_PUBLIC_URL: "https://ss.example.test/" });
    expect(ready).toMatchObject({ missing: [], redirectUri: "https://ss.example.test/api/oauth/google-search-console/callback" });
    expect(ready.endpoints.token).toBe("https://oauth2.googleapis.com/token");
    const saved = { id: process.env.SITESENSE_GOOGLE_CLIENT_ID, secret: process.env.SITESENSE_GOOGLE_CLIENT_SECRET };
    delete process.env.SITESENSE_GOOGLE_CLIENT_ID;
    delete process.env.SITESENSE_GOOGLE_CLIENT_SECRET;
    try {
      const s = await seedWorkspace(h);
      await expect(startSearchConsoleAuthorization(ctxFor(s))).rejects.toMatchObject({ code: "not-configured" });
    } finally {
      if (saved.id !== undefined) process.env.SITESENSE_GOOGLE_CLIENT_ID = saved.id;
      if (saved.secret !== undefined) process.env.SITESENSE_GOOGLE_CLIENT_SECRET = saved.secret;
    }
    const p = getProvider("google-search-console");
    expect(p?.kind).toBe("available");
    expect(p && p.kind === "available" && p.description).toMatch(/not been checked against Google/);
  });
});

describe("Search Console connection (mock Google)", () => {
  it("connects with PKCE and offline access, stores tokens encrypted, and refuses a replayed or foreign state", async () => {
    useMock();
    const s = await seedWorkspace(h);
    const url = new URL(await startSearchConsoleAuthorization(ctxFor(s)));
    expect(url.origin + url.pathname).toBe(g.endpoints.authorize);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: g.client.clientId, redirect_uri: REDIRECT, response_type: "code", scope: GSC_SCOPE, code_challenge_method: "S256", access_type: "offline", prompt: "consent" });
    const state = url.searchParams.get("state")!;
    expect(state.length).toBeGreaterThanOrEqual(43);
    const [pending] = await h.db.select().from(repo.schema.oauthStates).where(eq(repo.schema.oauthStates.workspaceId, s.workspace.id));
    expect(pending!.stateHash).not.toBe(state);
    expect(pending!.verifierEnvelope).not.toContain(url.searchParams.get("code_challenge")!);

    // Another user cannot finish this person's authorization.
    const back = await g.consent(url.toString());
    const intruder = (await seedWorkspace(h)).user;
    const foreign = await connectProvider({ ...ctxFor(s), actorId: intruder.id }, "google-search-console", { code: back.searchParams.get("code"), state });
    expect(foreign.ok).toBe(false);
    // The state was consumed by that attempt (single use), so the right user must start again.
    const replay = await connectProvider(ctxFor(s), "google-search-console", { code: back.searchParams.get("code"), state });
    expect(replay).toMatchObject({ ok: false, errors: { state: expect.stringMatching(/expired or was already used/) } });

    const { id, back: back2 } = await connect(s);
    const exchange = g.log.tokenRequests.filter((f) => f.grant_type === "authorization_code").at(-1)!;
    expect(exchange.code).toBe(back2.searchParams.get("code"));
    expect(exchange.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(exchange.redirect_uri).toBe(REDIRECT);
    const [row] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, id));
    expect(row).toMatchObject({ provider: "google-search-console", status: "connected" });
    expect(row!.credentialEnvelope).toBeTruthy();
    expect(row!.credentialEnvelope).not.toMatch(/ya29\.|1\/\/0g/);
    expect(JSON.stringify(row!.config)).not.toMatch(/ya29\.|1\/\/0g/);
    expect(await repo.listAuditEvents(h.db, s.workspace.id).then((e) => e.map((x) => x.action))).toContain("integration.connect");
  });

  it("expires a pending authorization after ten minutes", async () => {
    const s = await seedWorkspace(h);
    const state = await repo.createOAuthState(h.db, s.workspace.id, { userId: s.user.id, provider: "google-search-console", verifier: "v".repeat(43), redirectUri: REDIRECT }, KEY);
    await h.db.update(repo.schema.oauthStates).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.oauthStates.workspaceId, s.workspace.id));
    expect(await repo.consumeOAuthState(h.db, state, { userId: s.user.id, provider: "google-search-console" }, KEY)).toBeNull();
    const fresh = await repo.createOAuthState(h.db, s.workspace.id, { userId: s.user.id, provider: "google-search-console", verifier: "w".repeat(43), redirectUri: REDIRECT }, KEY);
    expect(await repo.consumeOAuthState(h.db, fresh, { userId: s.user.id, provider: "other" }, KEY)).toBeNull();
  });

  it("refuses a grant without Search Console access or without a refresh token", async () => {
    useMock();
    const s = await seedWorkspace(h);
    g.grantScope = "openid email";
    const back = await g.consent(await startSearchConsoleAuthorization(ctxFor(s)));
    expect(await connectProvider(ctxFor(s), "google-search-console", { code: back.searchParams.get("code"), state: back.searchParams.get("state") }))
      .toMatchObject({ ok: false, errors: { scope: expect.stringMatching(/not granted/) } });
    g.grantScope = null;
    g.omitRefreshToken = true;
    const back2 = await g.consent(await startSearchConsoleAuthorization(ctxFor(s)));
    expect(await connectProvider(ctxFor(s), "google-search-console", { code: back2.searchParams.get("code"), state: back2.searchParams.get("state") }))
      .toMatchObject({ ok: false, errors: { refresh: expect.stringMatching(/no refresh token/) } });
    expect(await repo.listIntegrations(h.db, s.workspace.id, "google-search-console")).toHaveLength(0);
  });

  it("chooses only a readable property, reports health from a real API call, and refreshes expired tokens", async () => {
    useMock();
    g.sites = [{ siteUrl: SITE, permissionLevel: "siteOwner" }, { siteUrl: "https://unverified.example.test/", permissionLevel: "siteUnverifiedUser" }];
    const s = await seedWorkspace(h);
    const site = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://example.test/" });
    const { id } = await connect(s);
    expect(await checkHealth(ctxFor(s), "google-search-console", id)).toMatchObject({ ok: false, state: "degraded", detail: expect.stringMatching(/can see 2 properties/) });
    await expect(selectSearchConsoleProperty(ctxFor(s), id, "https://unverified.example.test/", site.id)).rejects.toThrow(/siteUnverifiedUser/);
    await expect(selectSearchConsoleProperty(ctxFor(s), id, "https://other.example.test/", site.id)).rejects.toThrow(/no Search Console property/);
    await selectSearchConsoleProperty(ctxFor(s), id, SITE, site.id);
    expect(await checkHealth(ctxFor(s), "google-search-console", id)).toMatchObject({ ok: true, state: "healthy", detail: expect.stringContaining(SITE) });

    // Expire the stored access token: the next use refreshes it and stores the new one.
    const before = g.log.tokenRequests.filter((f) => f.grant_type === "refresh_token").length;
    const raw = JSON.parse((await repo.integrationSecret(h.db, s.workspace.id, id, KEY))!);
    await repo.setIntegrationSecret(h.db, s.workspace.id, id, JSON.stringify({ ...raw, expiresAt: Date.now() - 1 }), KEY);
    expect((await checkHealth(ctxFor(s), "google-search-console", id)).ok).toBe(true);
    expect(g.log.tokenRequests.filter((f) => f.grant_type === "refresh_token").length).toBe(before + 1);
    const after = JSON.parse((await repo.integrationSecret(h.db, s.workspace.id, id, KEY))!);
    expect(after.accessToken).not.toBe(raw.accessToken);
    expect(after.refreshToken).toBe(raw.refreshToken);
    expect(after.expiresAt).toBeGreaterThan(Date.now());
  });
});

describe("Search Console sync (gsc.sync)", () => {
  async function connected() {
    useMock();
    g.sites = [{ siteUrl: SITE, permissionLevel: "siteFullUser" }];
    const s = await seedWorkspace(h);
    const site = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://example.test/" });
    const { id } = await connect(s);
    await selectSearchConsoleProperty(ctxFor(s), id, SITE, site.id);
    return { s, site, id };
  }

  it("runs daily on the schedule (default policy rule) and notifies webhooks of position drops", async () => {
    const { s, site, id } = await connected();
    const end = day(3);
    const series: MockRow[] = [];
    for (let i = 0; i < 14; i++) {
      const d = addDays(end, -i);
      const pos = i < 7 ? 12 : 4; // last 7 days at 12, the 7 before at 4: a drop of 8 places
      series.push({ date: d, query: "seo audit tool", page: "https://example.test/audit", clicks: 1, impressions: 10, ctr: 0.1, position: pos });
      series.push({ date: d, query: "steady query", page: "https://example.test/", clicks: 2, impressions: 10, ctr: 0.2, position: 3 });
    }
    g.data[SITE] = series;
    const { webhook } = await repo.createWebhook(h.db, s.workspace.id, { url: "http://127.0.0.1:9/hook", events: ["notification.rank"], allowPrivateNetwork: true }, KEY);

    // tick() covers every workspace in this shared test database; only this workspace's proposals are checked.
    const ownProposals = async () => { const ids = await tick(h.db); return (await repo.listActions(h.db, s.workspace.id, {})).filter((a) => ids.includes(a.id)); };
    const mine = await ownProposals();
    expect(mine.map((a) => [a.actionType, a.status, a.trigger])).toEqual([["gsc.sync", "queued", "schedule"]]);
    expect(mine[0]!.input).toMatchObject({ connectionId: id, endDate: end, startDate: addDays(end, -27) });
    expect(await ownProposals()).toEqual([]); // in flight: not proposed twice
    await drain();
    const done = await repo.getAction(h.db, s.workspace.id, mine[0]!.id);
    expect(done).toMatchObject({ status: "succeeded", result: { rows: 28, rankDrops: 1 } });
    const notes = (await repo.listNotifications(h.db, s.workspace.id)).filter((n) => n.kind === "rank");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ severity: "medium", title: "1 query dropped in Google for example.test", link: `/app/rankings?website=${site.id}` });
    expect(notes[0]!.body).toContain('"seo audit tool": 4.0 → 12.0');
    const deliveries = await h.db.select().from(repo.schema.webhookDeliveries).where(eq(repo.schema.webhookDeliveries.webhookId, webhook.id));
    expect(deliveries.map((d) => d.event)).toEqual(["notification.rank"]);

    // Synced recently: the next tick proposes nothing for this connection, and a re-check does not notify twice.
    expect(await ownProposals()).toEqual([]);
    expect(await checkRankMovements(h.db, s.workspace.id, site.id)).toMatchObject({ notified: false, reason: "Already notified for this week" });
  });

  it("pages through Search Analytics politely and stores every row with its numbers, through the policy gate and queue", async () => {
    const { s, site, id } = await connected();
    g.data[SITE] = [...rows(5), ...rows(2, day(40))];
    Object.assign(gscTuning, { rowLimit: 2, minIntervalMs: 50 });
    const from = g.log.apiRequests.length;
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "gsc.sync", input: { connectionId: id, startDate: day(10), endDate: day(3) }, trigger: "user", principal: owner(s.user.id) });
    const [job] = await h.db.select().from(repo.schema.jobs).where(eq(repo.schema.jobs.workspaceId, s.workspace.id));
    expect(job).toMatchObject({ rateKey: `gsc:${id}`, rateLimit: 24, ratePeriodMs: 86_400_000, concurrencyKey: `target:${s.workspace.id}:integration:${id}` });
    await drain();
    const done = await repo.getAction(h.db, s.workspace.id, a.id);
    expect(done?.status).toBe("succeeded");
    // One day of data cannot be compared week over week, so the rank check ran and found nothing.
    expect(done?.result).toMatchObject({ rows: 5, requests: 3, siteUrl: SITE, truncated: false, rankDrops: 0 });

    const reqs = g.log.apiRequests.slice(from).filter((r) => r.path.endsWith("/searchAnalytics/query"));
    expect(reqs.map((r) => (r.body as { startRow: number }).startRow)).toEqual([0, 2, 4]);
    expect(reqs[0]!.path).toBe(`/webmasters/v3/sites/${encodeURIComponent(SITE)}/searchAnalytics/query`);
    expect(reqs[0]!.body).toMatchObject({ startDate: day(10), endDate: day(3), dimensions: ["date", "query", "page"], type: "web", dataState: "final", rowLimit: 2 });
    for (let i = 1; i < reqs.length; i++) expect(reqs[i]!.at - reqs[i - 1]!.at).toBeGreaterThanOrEqual(45);

    const stored = await repo.listGscRows(h.db, s.workspace.id, { websiteId: site.id });
    expect(stored).toHaveLength(5); // the two rows outside the range were not requested
    expect(stored.find((r) => r.query === "query 3")).toMatchObject({ date: day(5), page: "https://example.test/p3", clicks: 3, impressions: 40, position: 4.5, siteUrl: SITE, integrationId: id });
    expect((await repo.listGscSyncs(h.db, s.workspace.id, id))[0]).toMatchObject({ status: "succeeded", rows: 5, requests: 3 });
    expect(await repo.gscCoverage(h.db, s.workspace.id, site.id)).toMatchObject({ rows: 5, first: day(5), last: day(5) });

    // A second sync replaces revised numbers instead of duplicating rows.
    g.data[SITE] = rows(5).map((r) => ({ ...r, clicks: r.clicks + 100 }));
    await propose(h.db, { workspaceId: s.workspace.id, operation: "gsc.sync", input: { connectionId: id, startDate: day(10), endDate: day(3) }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    const again = await repo.listGscRows(h.db, s.workspace.id, { websiteId: site.id });
    expect(again).toHaveLength(5);
    expect(again.find((r) => r.query === "query 0")!.clicks).toBe(100);
  });

  it("retries after a quota error, and stops at the request limit", async () => {
    const { s, id } = await connected();
    g.data[SITE] = rows(6);
    g.quotaErrors = 1;
    Object.assign(gscTuning, { rowLimit: 2, minIntervalMs: 0, maxRequests: 2 });
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "gsc.sync", input: { connectionId: id, startDate: day(10), endDate: day(3) }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    const done = await repo.getAction(h.db, s.workspace.id, a.id);
    expect(done?.status).toBe("succeeded");
    expect(done?.result).toMatchObject({ rows: 4, requests: 2, truncated: true });
    const events = await repo.actionEventsFor(h.db, s.workspace.id, a.id);
    expect(events.map((e) => e.message).join("\n")).toMatch(/quota exceeded/i);
    const syncs = await repo.listGscSyncs(h.db, s.workspace.id, id);
    expect(syncs.map((x) => x.status).sort()).toEqual(["failed", "succeeded"]);
  });

  it("marks the connection for reconnecting when Google revokes the grant, and revoke erases the tokens", async () => {
    const { s, id } = await connected();
    g.data[SITE] = rows(1);
    g.revokeAll();
    const raw = JSON.parse((await repo.integrationSecret(h.db, s.workspace.id, id, KEY))!);
    await repo.setIntegrationSecret(h.db, s.workspace.id, id, JSON.stringify({ ...raw, expiresAt: 0 }), KEY);
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "gsc.sync", input: { connectionId: id, startDate: day(10), endDate: day(3) }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    expect((await repo.getAction(h.db, s.workspace.id, a.id))?.status).toBe("failed");
    const [row] = await repo.listIntegrations(h.db, s.workspace.id, "google-search-console");
    expect(row).toMatchObject({ status: "error", lastError: expect.stringMatching(/invalid_grant.*Connect Search Console again/) });

    // A fresh connection, then revoke: Google is asked to revoke, and SiteSense keeps no token.
    const { id: id2 } = await connect(s);
    const refreshToken = JSON.parse((await repo.integrationSecret(h.db, s.workspace.id, id2, KEY))!).refreshToken;
    await revokeConnection(ctxFor(s), "google-search-console", id2);
    expect(g.log.revoked).toContain(refreshToken);
    const [gone] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, id2));
    expect(gone).toMatchObject({ status: "revoked", credentialEnvelope: null });
  });

  it("keeps connections and rows inside their workspace", async () => {
    const { s, id, site } = await connected();
    g.data[SITE] = rows(2);
    await propose(h.db, { workspaceId: s.workspace.id, operation: "gsc.sync", input: { connectionId: id, startDate: day(10), endDate: day(3) }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    const other = await seedWorkspace(h);
    const a = await propose(h.db, { workspaceId: other.workspace.id, operation: "gsc.sync", input: { connectionId: id, startDate: day(10), endDate: day(3) }, trigger: "user", principal: owner(other.user.id) });
    await drain();
    expect((await repo.getAction(h.db, other.workspace.id, a.id))?.status).toBe("failed");
    expect(await repo.listGscRows(h.db, other.workspace.id, { websiteId: site.id })).toHaveLength(0);
    expect(await repo.listGscRows(h.db, s.workspace.id, { websiteId: site.id })).toHaveLength(2);
    await expect(selectSearchConsoleProperty(ctxFor(other), id, SITE, site.id)).rejects.toThrow(/not found/);
    const n = await h.db.$count(repo.schema.gscRows, and(eq(repo.schema.gscRows.workspaceId, other.workspace.id)));
    expect(n).toBe(0);
  });

  it("validates its input", async () => {
    const { s, id } = await connected();
    const bad = (input: unknown) => propose(h.db, { workspaceId: s.workspace.id, operation: "gsc.sync", input, trigger: "user", principal: owner(s.user.id) });
    await expect(bad({ connectionId: "nope" })).rejects.toThrow(/UUID/);
    await expect(bad({ connectionId: id, startDate: day(1), endDate: day(5) })).rejects.toThrow(/on or after/);
    await expect(bad({ connectionId: id, startDate: day(1), endDate: addDays(pacificToday(), 2) })).rejects.toThrow(/future/);
    await expect(bad({ connectionId: id, startDate: day(600), endDate: day(3) })).rejects.toThrow(/16 months/);
    const ok = await bad({ connectionId: id });
    expect(ok.input).toMatchObject({ connectionId: id, endDate: day(3), startDate: day(30) });
  });
});
