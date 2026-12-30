/**
 * Phase E3: site-level verification after a remediation is applied. The change's neighbourhood (the
 * changed pages, what they name, their linkers and same-title pages from the latest crawl, the sitemap)
 * is fetched and audited before and after writing; a new problem anywhere in it rolls the change back,
 * or marks it failed with evidence when the adapter cannot roll back. A local multi-page static site is
 * served through a logging proxy, so the tests can see every request (robots.txt, crawl delay, SSRF).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import * as repo from "@sitesense/database";
import { buildSiteScope, opTargets, registerAdapter, siteDiff, StaticHtmlAdapter, startStaticServer, type SiteAdapter, type StaticServer } from "@sitesense/adapters";
import { crawl, type CrawlPage } from "@sitesense/crawling";
import type { Finding } from "@sitesense/site-audit";
import { applyRemediationJob, approveRemediation, proposeRemediation, runOnce, saveSiteConnection, type Person } from "@sitesense/autopilot";
import { createWebsite, freshDb, seedWorkspace } from "./helpers";
import { hashTree, removeDir } from "./fixtures/projects";

const KEY = "site-verify-test-secret-key-0123456789abcdef";
let h: repo.DbHandle;
let base: string;
const servers: Array<{ close(): Promise<void> }> = [];
const prev = { key: process.env.SITESENSE_SECRET_KEY, roots: process.env.SITESENSE_ADAPTER_ROOTS, max: process.env.SITESENSE_VERIFY_MAX_PAGES };
let unregister: () => void;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "ss-siteverify-"));
  await mkdir(join(base, "sites"));
  process.env.SITESENSE_SECRET_KEY = KEY;
  process.env.SITESENSE_ADAPTER_ROOTS = join(base, "sites");
  h = await freshDb();
  // An adapter that cannot undo its writes on the live site (registered the way plugins add adapters).
  unregister = registerAdapter({
    kind: "static-norollback", label: "Static HTML (no rollback)", location: "folder",
    open: async (c, ctx) => {
      const inner = await StaticHtmlAdapter.open({ root: String(c.root), origin: ctx.siteUrl });
      const a: SiteAdapter = {
        kind: "static-norollback", label: "Static HTML (no rollback)", supports: inner.supports, canRollback: false,
        detect: () => inner.detect(), plan: async (ops) => ({ ...(await inner.plan(ops)), adapter: "static-norollback" }),
        read: (t) => inner.read(t), readPage: (p) => inner.readPage(p), write: (t, v) => inner.write(t, v),
      };
      return a;
    },
  });
});
afterEach(() => { if (prev.max === undefined) delete process.env.SITESENSE_VERIFY_MAX_PAGES; else process.env.SITESENSE_VERIFY_MAX_PAGES = prev.max; });
afterAll(async () => {
  unregister();
  for (const s of servers) await s.close();
  await h.close();
  await removeDir(base);
  for (const [k, v] of [["SITESENSE_SECRET_KEY", prev.key], ["SITESENSE_ADAPTER_ROOTS", prev.roots]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

const page = (title: string, links: string[], extra = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><meta name="description" content="About ${title}, a page of the verification fixture site.">${extra}</head>
<body><main><h1>${title}</h1><p>${"Words about this page for the audit. ".repeat(30)}</p>${links.map((l) => `<a href="${l}">${l}</a>`).join(" ")}</main></body></html>
`;

/** A served multi-page static site with robots.txt (Crawl-delay, a disallowed page) and a sitemap, behind a logging proxy. */
async function makeSite() {
  const root = await mkdtemp(join(base, "sites", "site-"));
  const inner = await startStaticServer(root);
  const log: Array<{ path: string; at: number }> = [];
  const proxy = http.createServer(async (req, res) => {
    log.push({ path: req.url ?? "", at: performance.now() });
    const r = await fetch(`${inner.url}${req.url}`, { method: req.method });
    const headers: Record<string, string> = {};
    r.headers.forEach((v, k) => { if (k !== "content-length" && k !== "content-encoding") headers[k] = v; });
    res.writeHead(r.status, headers);
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  servers.push(inner, { close: () => new Promise<void>((r) => { proxy.closeAllConnections(); proxy.close(() => r()); }) });
  const files: Record<string, string> = {
    "robots.txt": `User-agent: *\nAllow: /\nDisallow: /private\nCrawl-delay: 0.06\nSitemap: ${origin}/sitemap.xml\n`,
    "sitemap.xml": `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${["/", "/a", "/b", "/c", "/d", "/e"].map((p) => `  <url><loc>${origin}${p}</loc></url>`).join("\n")}\n</urlset>\n`,
    "index.html": page("Home", ["/a", "/b", "/d", "/e"]),
    "a.html": page("Page A", ["/", "/c", "/private"]),
    "b.html": page("Dup", ["/"]),
    "c.html": page("Page C", ["/"]),
    "d.html": page("Dup", ["/"]),
    "e.html": page("Dup", ["/"]),
    "private.html": page("Private", ["/"]),
  };
  for (const [f, c] of Object.entries(files)) await writeFile(join(root, f), c);
  return { root, origin, log };
}

async function setup(opts: { kind?: string; allowPrivateNetwork?: boolean; crawlFirst?: boolean } = {}) {
  const s = await seedWorkspace(h);
  const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
  const ws = s.workspace.id;
  const x = await makeSite();
  const site = await createWebsite(h.db, ws, { projectId: s.project.id, url: `${x.origin}/`, allowPrivateNetwork: opts.allowPrivateNetwork ?? true, crawlDelayMs: 20 });
  await saveSiteConnection(h.db, ws, owner, { websiteId: site.id, kind: opts.kind ?? "static", root: x.root, liveVerify: true }, { secretKey: KEY });
  await repo.setBudgetLimit(h.db, ws, "remediations", 10);
  let crawlId: string | null = null;
  if (opts.crawlFirst ?? true) {
    // The latest completed crawl, stored as the crawl pipeline stores it (pages with titles, internal links).
    const result = await crawl({ startUrl: `${x.origin}/`, allowPrivateNetwork: true, perHostDelayMs: 0, maxPages: 50 });
    const c = await repo.createCrawl(h.db, ws, site.id, `${x.origin}/`);
    await repo.insertPages(h.db, result.pages.map((p: CrawlPage) => ({ workspaceId: ws, crawlId: c.id, url: p.url, finalUrl: p.finalUrl, status: p.status, finalStatus: p.finalStatus, depth: p.depth, via: p.via, title: p.extract?.title ?? null, metaDescription: p.extract?.metaDescription ?? null, blockedByRobots: p.blockedByRobots, snapshot: p })));
    await repo.insertLinks(h.db, result.links.map((l) => ({ workspaceId: ws, crawlId: c.id, fromUrl: l.from, toUrl: l.to, internal: l.internal, nofollow: l.nofollow, anchorText: l.text })));
    await repo.updateCrawl(h.db, ws, c.id, { status: "succeeded" });
    crawlId = c.id;
  }
  x.log.length = 0;
  return { ws, owner, site, crawlId, ...x, original: await hashTree(x.root) };
}

const drain = async () => {
  for (let i = 0; i < 3; i++) {
    while (await runOnce(h.db, "site-verify-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) });
  }
};
async function applyOps(x: Awaited<ReturnType<typeof setup>>, ops: unknown[]) {
  const { remediation: r } = await proposeRemediation(h.db, x.ws, { kind: "user", id: x.owner.id, role: "owner" }, { websiteId: x.site.id, ops }, { secretKey: KEY });
  await approveRemediation(h.db, x.ws, x.owner, r.id, r.fingerprint);
  await drain();
  return (await repo.getRemediation(h.db, x.ws, r.id))!;
}
type Brief = { checkId: string; severity: string; title: string; urls: string[] };
type SiteV = { status: string; reason?: string; pages: number; truncated: number; byReason: Record<string, number>; linkersFrom: string | null; urls: Array<{ url: string; reasons: string[] }>; regressionsElsewhere: Brief[]; regressionsOnChanged: Brief[]; narrowed: Brief[]; delayMs: number; requests: number };
const siteOf = (r: repo.Remediation) => (r.verification as { site: SiteV }).site;
const trail = async (ws: string, id: string) => (await repo.remediationAuditTrail(h.db, ws, id)).map((e) => e.action);
const budgetUsed = async (ws: string) => (await repo.budgetsFor(h.db, ws)).find((b) => b.kind === "remediations")!.used;

describe("site-level verification after apply", () => {
  it("verifies a clean change on its neighbourhood: linkers from the latest crawl, robots.txt honoured, polite delay", async () => {
    const x = await setup();
    const r = await applyOps(x, [{ kind: "set-title", path: "/a", value: "Alpha, the first page" }]);
    expect(r.error).toBeNull();
    expect(r.status).toBe("applied");
    const v = siteOf(r);
    expect(v.status).toBe("checked");
    expect(v.linkersFrom).toBe(x.crawlId);
    expect(v.regressionsElsewhere).toEqual([]);
    const reasons = new Map(v.urls.map((u) => [new URL(u.url).pathname, u.reasons]));
    expect(reasons.get("/a")).toContain("changed");
    expect(reasons.get("/")).toEqual(expect.arrayContaining(["start", "linker"]));
    expect(reasons.get("/c")).toContain("link-target");
    expect(reasons.get("/private")).toContain("link-target");
    expect((r.verification as { method: string }).method).toMatch(/live re-fetch with audit of \d+ pages around the change/);
    // robots.txt disallows /private: it is in scope but never fetched.
    expect(x.log.map((l) => l.path)).not.toContain("/private");
    expect(x.log.map((l) => l.path)).toContain("/robots.txt");
    // Crawl-delay 0.06 s beats the website's 20 ms; consecutive page requests are at least that far apart.
    expect(v.delayMs).toBe(60);
    const pages = x.log.filter((l) => !/robots\.txt|sitemap\.xml/.test(l.path));
    const gaps = x.log.slice(1).map((l, i) => ({ gap: l.at - x.log[i]!.at, pages: pages.includes(l) && pages.includes(x.log[i]!) })).filter((g) => g.pages).map((g) => g.gap);
    expect(gaps.length).toBeGreaterThan(3);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(50);
    expect(await readFile(join(x.root, "a.html"), "utf8")).toContain("<title>Alpha, the first page</title>");
  });

  it("rolls back a change that orphans another page, with the evidence, and confirms the rollback cleared it", async () => {
    const x = await setup();
    // /a is the only page linking to /c, which the sitemap lists.
    const r = await applyOps(x, [{ kind: "replace-link", path: "/a", from: "/c", to: "/b" }]);
    expect(r.status).toBe("rolled_back");
    expect(r.error).toMatch(/introduced new problems: Orphan page.*\(on other pages: Orphan page \(in sitemap, no internal links\) at http:\/\/127\.0\.0\.1:\d+\/c\)/);
    const v = siteOf(r);
    expect(v.regressionsElsewhere.map((f) => [f.checkId, f.urls.map((u) => new URL(u).pathname)])).toEqual([["links.orphan", ["/c"]]]);
    expect(v.regressionsOnChanged).toEqual([]);
    expect((r.verification as { afterRollback: { clean: boolean } }).afterRollback).toMatchObject({ checked: true, clean: true, regressionsRemaining: [] });
    expect(await hashTree(x.root)).toBe(x.original);
    expect(await trail(x.ws, r.id)).toEqual(expect.arrayContaining(["remediation.written", "remediation.rolled-back"]));
    expect(await budgetUsed(x.ws)).toBe(0);
  });

  it("rolls back a title that duplicates another page's title (a check the per-page audit could not run)", async () => {
    const x = await setup();
    const r = await applyOps(x, [{ kind: "set-title", path: "/a", value: "Page C" }]);
    expect(r.status).toBe("rolled_back");
    const v = siteOf(r);
    expect(v.regressionsOnChanged.map((f) => [f.checkId, f.urls.map((u) => new URL(u).pathname).sort()])).toEqual([["meta.title-duplicate", ["/a", "/c"]]]);
    expect(await hashTree(x.root)).toBe(x.original);
  });

  it("rolls back a noindex on a page the sitemap lists", async () => {
    const x = await setup();
    const r = await applyOps(x, [{ kind: "set-robots-meta", path: "/b", value: "noindex" }]);
    expect(r.status).toBe("rolled_back");
    expect((r.verification as { regressions: Brief[] }).regressions.map((f) => f.checkId)).toContain("sitemap.noindex");
    expect(await hashTree(x.root)).toBe(x.original);
  });

  it("does not count a duplicate group that only lost a member as a regression; same-title pages come from the crawl", async () => {
    const x = await setup();
    const r = await applyOps(x, [{ kind: "set-title", path: "/d", value: "Delta" }]);
    expect(r.error).toBeNull();
    expect(r.status).toBe("applied");
    const v = siteOf(r);
    const reasons = new Map(v.urls.map((u) => [new URL(u.url).pathname, u.reasons]));
    expect(reasons.get("/b")).toContain("same-title");
    expect(reasons.get("/e")).toContain("same-title");
    expect(v.narrowed.map((f) => [f.checkId, f.urls.map((u) => new URL(u).pathname).sort()])).toEqual([["meta.title-duplicate", ["/b", "/e"]]]);
  });

  it("an adapter that cannot roll back: the change is marked failed with the evidence and stays on the site", async () => {
    const x = await setup({ kind: "static-norollback" });
    const r = await applyOps(x, [{ kind: "replace-link", path: "/a", from: "/c", to: "/b" }]);
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/cannot roll back automatically, so the change is still on the site/);
    expect((r.verification as { rollback: unknown; site: SiteV }).rollback).toEqual({ automatic: false, reason: "Static HTML (no rollback) cannot roll back" });
    expect(siteOf(r).regressionsElsewhere.map((f) => f.checkId)).toEqual(["links.orphan"]);
    expect(await readFile(join(x.root, "a.html"), "utf8")).toContain(`href="/b"`);
    expect(r.rolledBackAt).toBeNull();
    expect(await trail(x.ws, r.id)).toContain("remediation.rollback-unsupported");
    expect(await budgetUsed(x.ws)).toBe(1);
  });

  it("works without a previous crawl (no linkers) and caps the neighbourhood, saying how much was left out", async () => {
    process.env.SITESENSE_VERIFY_MAX_PAGES = "5";
    const x = await setup({ crawlFirst: false });
    const r = await applyOps(x, [{ kind: "set-robots-txt", content: `User-agent: *\nAllow: /\nDisallow: /private\nSitemap: ${x.origin}/sitemap.xml\n` }]);
    expect(r.error).toBeNull();
    const v = siteOf(r);
    expect(v).toMatchObject({ status: "checked", linkersFrom: null, pages: 5 });
    expect(v.truncated).toBeGreaterThan(0);
    expect(v.byReason.linker ?? 0).toBe(0);
  });

  it("writes nothing when the live site cannot be fetched before the change (SSRF guard)", async () => {
    const x = await setup({ allowPrivateNetwork: false, crawlFirst: false });
    const r = await applyOps(x, [{ kind: "set-title", path: "/a", value: "Never written" }]);
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/Could not read the live site before the change .*nothing was written/);
    expect(x.log).toEqual([]);
    expect(await hashTree(x.root)).toBe(x.original);
    expect(await budgetUsed(x.ws)).toBe(0);
  });

  it("a worker that lost the job's lease changes nothing (bookkeeping is fenced)", async () => {
    const x = await setup({ crawlFirst: false });
    const { remediation: p } = await proposeRemediation(h.db, x.ws, { kind: "user", id: x.owner.id, role: "owner" }, { websiteId: x.site.id, ops: [{ kind: "set-title", path: "/a", value: "Stale write" }] }, { secretKey: KEY });
    const { jobId } = await approveRemediation(h.db, x.ws, x.owner, p.id, p.fingerprint);
    // Another worker holds the job; this one runs the handler with a fence on a lease it does not hold.
    const claimed = await repo.claimJob(h.db, "current-holder", 60_000, ["remediation.apply"]);
    expect(claimed?.id).toBe(jobId);
    await expect(applyRemediationJob(h.db, { workspaceId: x.ws, payload: { remediationId: p.id } }, { secretKey: KEY, fenced: (fn) => repo.withJobLease(h.db, jobId, "stale-worker", 60_000, fn) })).rejects.toBeInstanceOf(repo.LeaseLostError);
    expect((await repo.getRemediation(h.db, x.ws, p.id))!.status).toBe("approved");
    expect(await trail(x.ws, p.id)).not.toContain("remediation.apply-start");
    expect(await hashTree(x.root)).toBe(x.original);
    expect(await budgetUsed(x.ws)).toBe(0);
  });
});

describe("site scope and diff (units)", () => {
  const origin = "https://example.test";
  it("orders the neighbourhood by priority, keeps one origin and caps it", () => {
    const s = buildSiteScope({
      siteUrl: `${origin}/`, ops: [{ kind: "set-canonical", path: "/a", href: "/canon" }, { kind: "replace-link", path: "/a", from: "/old", to: "https://other.test/x" }],
      changed: [], sitemapUrls: [`${origin}/s1`], max: 4,
      known: { linkersOf: (u) => (u.endsWith("/a") ? [`${origin}/l1`, "https://other.test/l2"] : []), sameTitle: [`${origin}/t1`], sameDescription: [] },
    });
    expect(s.entries.map((e) => [new URL(e.url).pathname, e.reasons])).toEqual([["/", ["start"]], ["/a", ["changed"]], ["/canon", ["canonical"]], ["/old", ["link-target"]]]);
    expect(s.truncated).toBe(2); // /l1 (linker), /t1 (same-title); other hosts and the sitemap (no site-file op) are not in scope
    expect(opTargets({ kind: "set-sitemap", urls: [`${origin}/x`] }, origin)).toEqual([{ url: `${origin}/x`, reason: "sitemap" }]);
  });

  it("separates regressions on the changed pages from those elsewhere and ignores narrowed groups", () => {
    const f = (checkId: string, severity: string, urls: string[]): Finding => ({ checkId, severity: severity as Finding["severity"], title: checkId, category: "links", fingerprint: `${checkId}:${[...urls].sort().join("|")}`, affectedUrls: urls, evidence: {}, remediation: "" });
    const before = [f("meta.title-duplicate", "medium", [`${origin}/b`, `${origin}/d`, `${origin}/e`])];
    const after = [f("meta.title-duplicate", "medium", [`${origin}/b`, `${origin}/e`]), f("links.orphan", "medium", [`${origin}/c`]), f("meta.title-long", "low", [`${origin}/a`])];
    const d = siteDiff({ findings: before, auditedPaths: ["/a", "/b", "/c", "/d", "/e"] }, { findings: after, pages: [] }, origin, [`${origin}/a`]);
    expect(d.narrowed.map((x) => x.checkId)).toEqual(["meta.title-duplicate"]);
    expect(d.regressions.map((x) => x.checkId)).toEqual(["links.orphan"]);
    expect(d.elsewhere.map((x) => x.checkId)).toEqual(["links.orphan"]);
    expect(d.onChanged.map((x) => x.checkId)).toEqual(["meta.title-long"]);
    expect(d.resolved.map((x) => x.checkId)).toEqual(["meta.title-duplicate"]);
  });
});
