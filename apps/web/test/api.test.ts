/**
 * /api/v1 route handlers, called directly with real API keys against a fresh database.
 * Covers authentication, scopes, workspace isolation, rate limiting, CSV safety and the crawl request path.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { freshDb, seedWorkspace } from "../../../tests/helpers";

// Requests without a Bearer token fall back to the session cookie; there is no request scope here.
vi.mock("@/lib/auth", () => ({ getSession: async () => null }));

const g = globalThis as unknown as { __sitesenseDb?: Promise<repo.DbHandle> };
let h: repo.DbHandle;

const websites = await import("@/app/api/v1/websites/route");
const crawls = await import("@/app/api/v1/crawls/route");
const findings = await import("@/app/api/v1/crawls/[id]/findings/route");
const sitemap = await import("@/app/api/v1/crawls/[id]/sitemap.xml/route");
const actions = await import("@/app/api/v1/actions/[id]/route");
const requestCrawl = await import("@/app/api/v1/websites/[id]/crawls/route");
const openapi = await import("@/app/api/v1/openapi.json/route");
const remediations = await import("@/app/api/v1/remediations/route");
const remediation = await import("@/app/api/v1/remediations/[id]/route");
const plugins = await import("@/app/api/v1/plugins/route");
const adapters = await import("@/app/api/v1/adapters/route");

const BASE = "http://sitesense.test/api/v1";
const req = (path: string, key?: string, init: RequestInit = {}) =>
  new Request(`${BASE}${path}`, { ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.headers as Record<string, string> | undefined) } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const ALL = ["project.read", "project.write", "crawl.run", "audit.read", "action.approve", "action.execute", "report.export"];

async function setup() {
  const s = await seedWorkspace(h);
  const site = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `https://${s.workspace.id.slice(0, 8)}.example/` });
  const crawl = await repo.createCrawl(h.db, s.workspace.id, site.id, site.url);
  await repo.updateCrawl(h.db, s.workspace.id, crawl.id, { status: "succeeded", finishedAt: new Date() });
  const { key } = await repo.createApiKey(h.db, s.workspace.id, "all", ALL, s.user.id);
  return { s, site, crawl, key };
}

let A: Awaited<ReturnType<typeof setup>>;
let B: Awaited<ReturnType<typeof setup>>;

beforeAll(async () => {
  h = await freshDb();
  g.__sitesenseDb = Promise.resolve(h);
  A = await setup();
  B = await setup();
});
afterAll(async () => {
  g.__sitesenseDb = undefined;
  await h.close();
});

describe("authentication", () => {
  it("rejects missing, malformed, unknown and revoked keys with 401", async () => {
    for (const r of [req("/websites"), req("/websites", "ss_not-a-real-key"), req("/websites", "")]) {
      const res = await websites.GET(r);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe("unauthorized");
    }
    const { key, record } = await repo.createApiKey(h.db, A.s.workspace.id, "to-revoke", ["project.read"], A.s.user.id);
    expect((await websites.GET(req("/websites", key))).status).toBe(200);
    await repo.revokeApiKey(h.db, A.s.workspace.id, record.id);
    expect((await websites.GET(req("/websites", key))).status).toBe(401);
  });

  it("never echoes the key or its hash in responses", async () => {
    const body = await (await websites.GET(req("/websites", A.key))).text();
    expect(body).not.toContain(A.key);
    expect(body).not.toMatch(/keyHash|key_hash/);
  });
});

describe("scopes", () => {
  it("returns 403 when the key lacks the route's scope", async () => {
    const { key: auditOnly } = await repo.createApiKey(h.db, A.s.workspace.id, "audit", ["audit.read"], A.s.user.id);
    expect((await websites.GET(req("/websites", auditOnly))).status).toBe(403);
    expect((await actions.GET(req("/actions/x", auditOnly), params(A.site.id))).status).toBe(403);
    expect((await requestCrawl.POST(req(`/websites/${A.site.id}/crawls`, auditOnly, { method: "POST" }), params(A.site.id))).status).toBe(403);
    expect((await crawls.GET(req("/crawls", auditOnly))).status).toBe(200);

    const { key: readOnly } = await repo.createApiKey(h.db, A.s.workspace.id, "read", ["project.read"], A.s.user.id);
    expect((await findings.GET(req(`/crawls/${A.crawl.id}/findings`, readOnly), params(A.crawl.id))).status).toBe(403);
    expect((await sitemap.GET(req(`/crawls/${A.crawl.id}/sitemap.xml`, readOnly), params(A.crawl.id))).status).toBe(403);
  });

  it("ignores management scopes even if a key carries them", async () => {
    const { key } = await repo.createApiKey(h.db, A.s.workspace.id, "sneaky", ["policy.manage", "user.manage"], A.s.user.id);
    // No route accepts these scopes, and they grant nothing else.
    expect((await websites.GET(req("/websites", key))).status).toBe(403);
  });
});

describe("workspace isolation", () => {
  it("lists only the key's own workspace", async () => {
    const a = (await (await websites.GET(req("/websites", A.key))).json()).data as Array<{ id: string }>;
    expect(a.map((w) => w.id)).toEqual([A.site.id]);
    const c = (await (await crawls.GET(req(`/crawls?websiteId=${B.site.id}`, A.key))).json()).data as unknown[];
    expect(c).toHaveLength(0);
  });

  it("answers 404 for another workspace's crawl, sitemap, action and website", async () => {
    expect((await findings.GET(req(`/crawls/${B.crawl.id}/findings`, A.key), params(B.crawl.id))).status).toBe(404);
    expect((await sitemap.GET(req(`/crawls/${B.crawl.id}/sitemap.xml`, A.key), params(B.crawl.id))).status).toBe(404);
    const res = await requestCrawl.POST(req(`/websites/${B.site.id}/crawls`, A.key, { method: "POST" }), params(B.site.id));
    expect(res.status).toBe(404);
    expect(await repo.listActions(h.db, B.s.workspace.id)).toHaveLength(0);
  });

  it("rejects ids that are not UUIDs with 400", async () => {
    expect((await findings.GET(req("/crawls/../findings", A.key), params("../etc"))).status).toBe(400);
    expect((await actions.GET(req("/actions/1", A.key), params("1 OR 1=1"))).status).toBe(400);
  });
});

describe("query parameters", () => {
  it("rejects invalid filter values with 400 instead of ignoring them", async () => {
    const bad = [
      await crawls.GET(req("/crawls?websiteId=not-a-uuid", A.key)),
      await findings.GET(req(`/crawls/${A.crawl.id}/findings?severity=urgent`, A.key), params(A.crawl.id)),
      await findings.GET(req(`/crawls/${A.crawl.id}/findings?state=open`, A.key), params(A.crawl.id)),
      await findings.GET(req(`/crawls/${A.crawl.id}/findings?format=xlsx`, A.key), params(A.crawl.id)),
    ];
    for (const res of bad) {
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("invalid_parameter");
    }
    expect((await findings.GET(req(`/crawls/${A.crawl.id}/findings?severity=high&state=new&format=json`, A.key), params(A.crawl.id))).status).toBe(200);
    expect((await crawls.GET(req(`/crawls?websiteId=${A.site.id}`, A.key))).status).toBe(200);
  });
});

describe("adapter capability matrix", () => {
  it("lists every adapter and operation with a level and a reason", async () => {
    const res = await adapters.GET(req("/adapters", A.key));
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<{ kind: string; capabilities: Record<string, { level: string; note: string }> }>; operations: Array<{ kind: string }> };
    expect(body.data.map((r) => r.kind)).toEqual(expect.arrayContaining(["static", "nextjs", "astro", "nuxt", "sveltekit", "express", "cloudflare", "wordpress"]));
    expect(body.operations.map((o) => o.kind)).toContain("set-redirect");
    for (const r of body.data) for (const o of body.operations) expect(["supported", "partial", "unsupported"]).toContain(r.capabilities[o.kind]!.level);
    expect(body.data.find((r) => r.kind === "cloudflare")!.capabilities["set-header"]!.level).toBe("supported");
    expect((await adapters.GET(req("/adapters"))).status).toBe(401);
  });
});

describe("plugins", () => {
  it("lists every process's plugin reports to keys with integration.manage, without server paths", async () => {
    await repo.reportPluginStatus(h.db, "worker-a", [
      { key: "good", processKind: "worker", name: "good", version: "1.0.0", mode: "isolated", decision: "isolated (own process)", detail: { folder: "good", path: "/srv/plugins/good", checks: ["plugin.good.x"] }, health: { runs: 3, crashes: 1, disabled: false } },
      { key: "bad", processKind: "worker", name: "bad", version: "?", mode: "refused", decision: "refused: It is not signed.", detail: { folder: "bad", path: "/srv/plugins/bad", error: "It is not signed." }, health: null },
    ]);
    const { key } = await repo.createApiKey(h.db, A.s.workspace.id, "plugins", ["integration.manage"], A.s.user.id);
    const res = await plugins.GET(req("/plugins", key));
    expect(res.status).toBe(200);
    const body = await res.json();
    const good = body.data.find((p: { name: string }) => p.name === "good");
    expect(good).toMatchObject({ mode: "isolated", process: { id: "worker-a", kind: "worker" }, checks: ["plugin.good.x"], health: { runs: 3, crashes: 1 } });
    expect(JSON.stringify(body)).not.toContain("/srv/plugins");
    expect(body.data.find((p: { name: string }) => p.name === "bad")).toMatchObject({ mode: "refused", error: "It is not signed." });
    expect((await plugins.GET(req("/plugins", A.key))).status).toBe(403);
    // A new report from the same process replaces its rows.
    await repo.reportPluginStatus(h.db, "worker-a", []);
    expect((await (await plugins.GET(req("/plugins", key))).json()).data).toEqual([]);
  });
});

describe("OpenAPI document", () => {
  const routes: Record<string, (r: Request) => Promise<Response>> = {
    "GET /websites": (r) => websites.GET(r),
    "POST /websites/{id}/crawls": (r) => requestCrawl.POST(r, params(A.site.id)),
    "GET /crawls": (r) => crawls.GET(r),
    "GET /crawls/{id}/findings": (r) => findings.GET(r, params(A.crawl.id)),
    "GET /crawls/{id}/sitemap.xml": (r) => sitemap.GET(r, params(A.crawl.id)),
    "GET /actions/{id}": (r) => actions.GET(r, params(A.site.id)),
    "GET /remediations": (r) => remediations.GET(r),
    "POST /remediations": (r) => remediations.POST(new Request(r.url, { method: "POST", headers: r.headers, body: JSON.stringify({ websiteId: A.site.id, ops: [] }) })),
    "GET /remediations/{id}": (r) => remediation.GET(r, params(A.site.id)),
    "GET /plugins": (r) => plugins.GET(r),
    "GET /adapters": (r) => adapters.GET(r),
  };

  it("documents exactly the routes that exist on disk", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const { join, relative, sep } = await import("node:path");
    const root = join(process.cwd(), "apps/web/app/api/v1");
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f === "route.ts" ? [relative(root, d).split(sep).join("/")] : []);
    const onDisk = walk(root).filter((p) => p !== "openapi.json").map((p) => "/" + p.replace(/\[(\w+)\]/g, "{$1}")).sort();
    const spec = await (await openapi.GET()).json();
    expect(Object.keys(spec.paths).sort()).toEqual(onDisk);
    const documented = Object.entries(spec.paths).flatMap(([path, ops]) => Object.keys(ops as object).map((m) => `${m.toUpperCase()} ${path}`));
    expect(documented.sort()).toEqual(Object.keys(routes).sort());
  });

  it("states for each endpoint the scope it really enforces", async () => {
    const spec = await (await openapi.GET()).json();
    for (const [name, call] of Object.entries(routes)) {
      const [method, path] = name.split(" ") as [string, string];
      const doc = spec.paths[path][method.toLowerCase()];
      const scope = /Scope: ([a-z]+\.[a-z]+)/.exec(doc.description ?? "")?.[1];
      expect(scope, `${name} documents its scope`).toBeTruthy();
      const { key: only } = await repo.createApiKey(h.db, A.s.workspace.id, `only ${scope}`, [scope!], A.s.user.id);
      const { key: others } = await repo.createApiKey(h.db, A.s.workspace.id, `not ${scope}`, ALL.filter((x) => x !== scope), A.s.user.id);
      const withScope = await call(req(path, only, { method }));
      expect(withScope.status, `${name} with ${scope}: ${await withScope.clone().text()}`).not.toBe(403);
      expect((await call(req(path, others, { method }))).status, `${name} without ${scope}`).toBe(403);
    }
  });
});

describe("exports", () => {
  it("serves findings as JSON with provenance and as formula-safe CSV", async () => {
    await h.db.insert(repo.schema.findings).values({
      workspaceId: A.s.workspace.id, websiteId: A.site.id, crawlId: A.crawl.id, checkId: "title.missing", category: "content",
      severity: "high", title: '=HYPERLINK("https://evil.example","click")', fingerprint: "fp1",
      affectedUrls: ["https://a.example/,x"], evidence: { note: 'quote " and comma ,' }, remediation: "+add a title",
    });
    const json = await (await findings.GET(req(`/crawls/${A.crawl.id}/findings`, A.key), params(A.crawl.id))).json();
    expect(json.provenance).toMatchObject({ source: "sitesense.site-audit", certainty: "verified", crawlId: A.crawl.id });
    expect(json.data).toHaveLength(1);

    const res = await findings.GET(req(`/crawls/${A.crawl.id}/findings?format=csv`, A.key), params(A.crawl.id));
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="findings-[0-9a-f]{8}\.csv"$/);
    const csv = await res.text();
    const [header, row] = csv.split("\n");
    expect(header).toBe("severity,state,check,category,title,affected_urls,evidence,remediation,source,certainty,observed_at");
    expect(row).toContain(`"'=HYPERLINK(""https://evil.example"",""click"")"`);
    expect(row).toContain(",'+add a title,");
    expect(row).not.toMatch(/,=|,\+|,-|,@/);
  });

  it("serves an XML sitemap", async () => {
    const res = await sitemap.GET(req(`/crawls/${A.crawl.id}/sitemap.xml`, A.key), params(A.crawl.id));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/xml");
    expect(await res.text()).toMatch(/^<\?xml[^>]*\?>\s*<urlset/);
  });
});

describe("crawl requests", () => {
  it("go through AutoPilot policy and can be followed as an action", async () => {
    const res = await requestCrawl.POST(req(`/websites/${A.site.id}/crawls`, A.key, { method: "POST" }), params(A.site.id));
    expect([202, 403]).toContain(res.status);
    const { data } = await res.json();
    expect(data.actionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.authorization).toBeTruthy();
    const action = await (await actions.GET(req(`/actions/${data.actionId}`, A.key), params(data.actionId))).json();
    expect(action.data).toMatchObject({ id: data.actionId, trigger: "api", actionType: "crawl.website" });
    expect(action.data.events.length).toBeGreaterThan(0);
    // Another workspace cannot follow it.
    expect((await actions.GET(req(`/actions/${data.actionId}`, B.key), params(data.actionId))).status).toBe(404);
  });
});

describe("remediations", () => {
  it("lets keys with project.write propose (refused here: the site is not connected) and never approve; reads are isolated", async () => {
    const post = (key: string, body: unknown) => remediations.POST(req("/remediations", key, { method: "POST", body: JSON.stringify(body) }));
    const res = await post(A.key, { websiteId: A.site.id, ops: [{ kind: "set-title", path: "/", value: "X" }] });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/not connected for changes/);
    expect((await post(A.key, { websiteId: A.site.id, ops: [{ kind: "rm -rf", path: "/" }] })).status).toBe(400);
    expect((await post(A.key, { websiteId: "x", ops: [] })).status).toBe(400);
    expect((await remediations.POST(req("/remediations", A.key, { method: "POST", body: "{" }))).status).toBe(400);
    expect((await remediations.POST(req("/remediations", A.key, { method: "POST", body: "x".repeat(300 * 1024) }))).status).toBe(413);
    // A row of workspace A is invisible to B and is listed without its snapshot.
    const [r] = await h.db.insert(repo.schema.remediations).values({ workspaceId: A.s.workspace.id, websiteId: A.site.id, adapter: "static", title: "t", status: "applied", ops: [], edits: [], refused: [], notes: [], fingerprint: "f", findings: [], proposedByKind: "user", proposedBy: A.s.user.id, decision: { effect: "require_approval", reasons: [] }, snapshot: [{ target: "file:index.html", content: "secret-before" }] }).returning();
    expect((await remediation.GET(req(`/remediations/${r!.id}`, B.key), params(r!.id))).status).toBe(404);
    const one = await (await remediation.GET(req(`/remediations/${r!.id}`, A.key), params(r!.id))).json();
    expect(one.data).toMatchObject({ id: r!.id, approvals: [] });
    expect(JSON.stringify(one)).not.toContain("secret-before");
    expect((await (await remediations.GET(req("/remediations", B.key))).json()).data).toEqual([]);
    expect((await remediations.GET(req("/remediations?status=bogus", A.key))).status).toBe(400);
  });
});

describe("remediation verification and preview state (E3)", () => {
  it("returns the site-level check without the stored before-state, and the persistent preview record without server internals", async () => {
    const site = { status: "checked", pages: 6, truncated: 2, byReason: { changed: 1, linker: 2 }, linkersFrom: A.crawl.id, urls: [], requests: 6, delayMs: 60,
      regressionsOnChanged: [], regressionsElsewhere: [{ checkId: "links.orphan", severity: "medium", title: "Orphan page", urls: ["https://a.example/c"] }], narrowed: [] };
    const [r] = await h.db.insert(repo.schema.remediations).values({ workspaceId: A.s.workspace.id, websiteId: A.site.id, adapter: "static", title: "t", status: "rolled_back", ops: [], edits: [], refused: [], notes: [], fingerprint: "f2", findings: [], proposedByKind: "user", proposedBy: A.s.user.id, decision: { effect: "require_approval", reasons: [] },
      verification: { ok: false, method: "m", site, afterRollback: { checked: true, clean: true, regressionsRemaining: [] }, siteBefore: { pages: [{ html: "before-state-body" }] } } }).returning();
    const { preview } = await repo.createPreviewRecord(h.db, A.s.workspace.id, { remediationId: r!.id, fingerprint: "f2", requestedBy: null, ttlMs: 60_000 });
    // A served preview whose worker stopped renewing its lease, taken over once already.
    await h.db.update(repo.schema.previews).set({ status: "ready", kind: "served", holder: "worker-secret-id", host: "host-secret", dir: "C:/secret/twin-dir", url: "http://127.0.0.1:4555/", port: 4555, generation: 3, adoptions: 1, leaseUntil: new Date(Date.now() - 5000) }).where(eq(repo.schema.previews.id, preview.id));
    const body = await (await remediation.GET(req(`/remediations/${r!.id}`, A.key), params(r!.id))).json();
    expect(body.data.verification.site).toMatchObject({ status: "checked", truncated: 2, regressionsElsewhere: [{ checkId: "links.orphan" }] });
    expect(body.data.verification.afterRollback).toEqual({ checked: true, clean: true, regressionsRemaining: [] });
    expect(body.data.previewState).toMatchObject({ id: preview.id, state: "holder-lost", holderAlive: false, adoptions: 1, generation: 3, url: "http://127.0.0.1:4555/" });
    expect(body.data.previewState.description).toMatch(/stopped renewing it.*taken over by another worker once/);
    const text = JSON.stringify(body);
    for (const secret of ["before-state-body", "siteBefore", "worker-secret-id", "host-secret", "twin-dir"]) expect(text).not.toContain(secret);
    // Past its expiry the address is withheld, whatever the summary says.
    await h.db.update(repo.schema.previews).set({ expiresAt: new Date(Date.now() - 1000), leaseUntil: new Date(Date.now() + 30_000) }).where(eq(repo.schema.previews.id, preview.id));
    const later = await (await remediation.GET(req(`/remediations/${r!.id}`, A.key), params(r!.id))).json();
    expect(later.data.previewState).toMatchObject({ state: "expired", url: null });
    // No preview yet: null, not an invented state.
    const [r2] = await h.db.insert(repo.schema.remediations).values({ workspaceId: A.s.workspace.id, websiteId: A.site.id, adapter: "static", title: "t", status: "awaiting_approval", ops: [], edits: [], refused: [], notes: [], fingerprint: "f3", findings: [], proposedByKind: "user", proposedBy: A.s.user.id, decision: { effect: "require_approval", reasons: [] } }).returning();
    expect((await (await remediation.GET(req(`/remediations/${r2!.id}`, A.key), params(r2!.id))).json()).data).toMatchObject({ previewState: null, verification: null });
  });
});

describe("rate limiting", () => {
  it("allows 120 requests a minute per key, then answers 429 with Retry-After", async () => {
    const { key } = await repo.createApiKey(h.db, A.s.workspace.id, "burst", ["project.read"], A.s.user.id);
    for (let i = 0; i < 120; i++) expect((await websites.GET(req("/websites", key))).status).toBe(200);
    const res = await websites.GET(req("/websites", key));
    expect(res.status).toBe(429);
    const retry = Number(res.headers.get("retry-after"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);
    // Other keys are unaffected.
    expect((await websites.GET(req("/websites", A.key))).status).toBe(200);
  });

  it("limits invalid keys per client address, before any key lookup", async () => {
    const from = (ip: string, key: string) => req("/websites", key, { headers: { "x-forwarded-for": `198.51.100.7, ${ip}` } });
    for (let i = 0; i < 30; i++) expect((await websites.GET(from("203.0.113.9", `ss_guess-${i}`))).status).toBe(401);
    const blocked = await websites.GET(from("203.0.113.9", "ss_guess-31"));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    // Once blocked, even a valid key from that address gets no answer about the key.
    expect((await websites.GET(from("203.0.113.9", A.key))).status).toBe(429);
    // The forgeable first X-Forwarded-For entry does not matter; another proxy-reported address is unaffected.
    expect((await websites.GET(from("203.0.113.10", "ss_guess-x"))).status).toBe(401);
    expect((await websites.GET(from("203.0.113.10", A.key))).status).toBe(200);
  });

  it("caps invalid keys from all addresses together, so forged addresses do not help", async () => {
    // Other addresses already sent 999 invalid keys in this window (earlier tests counted some too).
    let { count } = await repo.rateLimitHit(h.db, "api-invalid:*", 1000, 600_000);
    while (count < 999) ({ count } = await repo.rateLimitHit(h.db, "api-invalid:*", 1000, 600_000));
    const forged = (n: number) => req("/websites", `ss_guess-g${n}`, { headers: { "x-forwarded-for": `192.0.2.${n}` } });
    expect((await websites.GET(forged(1))).status).toBe(401);
    expect((await websites.GET(forged(2))).status).toBe(429);
    // Valid keys are still served.
    expect((await websites.GET(req("/websites", A.key, { headers: { "x-forwarded-for": "192.0.2.3" } }))).status).toBe(200);
  });

  it("keeps API key limits in the database, shared by every web process", async () => {
    const { key, record } = await repo.createApiKey(h.db, A.s.workspace.id, "shared", ["project.read"], A.s.user.id);
    // Another replica already used up this key's window.
    for (let i = 0; i < 120; i++) await repo.rateLimitHit(h.db, `api:${record.id}`, 120, 60_000);
    expect((await websites.GET(req("/websites", key))).status).toBe(429);
  });
});
