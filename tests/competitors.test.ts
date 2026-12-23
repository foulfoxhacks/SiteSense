import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { pageTerms, topicOverlap } from "@sitesense/competitor-graph";
import { propose, runOnce } from "@sitesense/autopilot";
import type { CrawlPage } from "@sitesense/crawling";
import { freshDb, seedWorkspace } from "./helpers";
import { startRouteSite, type FixtureRoutes, type FixtureSite } from "./fixtures/site";

const html = { "content-type": "text/html; charset=utf-8" };
const layout = (title: string, body: string, head = "") => `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body><main>${body}</main></body></html>`;
const page = (title: string, body: string, head = "") => ({ status: 200, headers: html, body: layout(title, `<h1>${title}</h1>${body}`, head) });
const para = (s: string) => `<p>${s}</p>`;

const ownRoutes = (): FixtureRoutes => ({
  "/": page("Robots guides", para("Robots rules and sitemap files for every site owner. Robots rules decide what crawlers fetch.") + `<a href="/guides/robots">Robots</a> <a href="/pricing">Pricing</a> <a href="/about">About</a>`),
  "/guides/robots": page("Robots rules explained", para("Robots rules, robots directives and sitemap discovery explained with examples.")),
  "/pricing": page("Pricing plans", para("Pricing plans for teams. Pricing plans include support.")),
  "/about": page("About us", para("A small team writing about sitemap files.")),
});

function competitorRoutes(own: string): FixtureRoutes {
  return {
    "/robots.txt": { status: 200, headers: { "content-type": "text/plain" }, body: "User-agent: *\nDisallow: /private\n" },
    "/": page("Competitor home", para("Backlinks and robots rules for search.") + `<a href="/blog/x">X</a> <a href="/blog/y">Y</a> <a href="/nofollow-page">NF</a> <a href="/private/p">P</a>`),
    "/blog/x": page("Backlinks audit", para("Backlinks audit with robots rules. Backlinks audit checklist.") + `<a href="${own}/guides/robots">a great robots guide</a> <a rel="nofollow" href="${own}/pricing">their pricing</a>`),
    "/blog/y": page("Backlinks outreach", para("Backlinks outreach and anchor text.") + `<a href="${own}/about">about them</a>`),
    "/nofollow-page": page("Link list", para("Links we do not vouch for.") + `<a href="${own}/">home</a>`, `<meta name="robots" content="noindex, nofollow">`),
    "/private/p": page("Private", `<a href="${own}/private-link">hidden</a>`),
  };
}

let h: Awaited<ReturnType<typeof freshDb>>;
let own: FixtureSite, comp: FixtureSite, sister: FixtureSite;
let compTable: FixtureRoutes;
beforeAll(async () => {
  h = await freshDb();
  own = await startRouteSite(ownRoutes);
  comp = await startRouteSite((o) => (compTable = competitorRoutes(own.origin)));
  sister = await startRouteSite(() => ({ "/": page("Sister site", para("We recommend this.") + `<a href="${own.origin}/pricing">our partner's pricing</a>`) }));
});
afterAll(async () => { await h.close(); await Promise.all([own.close(), comp.close(), sister.close()]); });

const owner = (id: string) => ({ kind: "user" as const, id, role: "owner" as const });
/** Runs every job, including retries waiting for their backoff. */
const drain = async () => {
  for (let i = 0; i < 5; i++) {
    while (await runOnce(h.db, "competitor-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.status, "queued"));
  }
};

describe("CompetitorGraph end to end", () => {
  it("crawls a competitor politely, stores its inventory and topics, and records backlinks with provenance", async () => {
    const s = await seedWorkspace(h);
    const ws = s.workspace.id;
    const site = await repo.createWebsite(h.db, ws, { projectId: s.project.id, url: `${own.origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
    const c = await repo.createCompetitor(h.db, ws, { websiteId: site.id, url: `${comp.origin}/`, label: "Rival", allowPrivateNetwork: true, crawlDelayMs: 0 });

    const a = await propose(h.db, { workspaceId: ws, operation: "crawl.competitor", input: { competitorId: c.id }, trigger: "user", principal: owner(s.user.id) });
    expect(a.status).toBe("queued");
    await drain();
    const done = (await repo.getAction(h.db, ws, a.id))!;
    expect(done.status, JSON.stringify(done.result)).toBe("succeeded");
    const run = (await repo.latestCompetitorCrawl(h.db, ws, c.id))!;
    expect(run.status).toBe("succeeded");

    // robots.txt is honoured: the disallowed page was never requested and its link is not recorded.
    expect(comp.hits.some((x) => x.startsWith("/private"))).toBe(false);
    // No request went to the user's site from the competitor crawl (external links are not checked).
    expect(own.hits).toEqual([]);

    const pages = await repo.listCompetitorPages(h.db, ws, run.id);
    const byPath = new Map(pages.map((p) => [new URL(p.url).pathname, p]));
    expect([...byPath.keys()].sort()).toEqual(["/", "/blog/x", "/blog/y", "/nofollow-page", "/private/p"]);
    expect(byPath.get("/private/p")!.blockedByRobots).toBe(true);
    expect(byPath.get("/blog/x")).toMatchObject({ status: 200, title: "Backlinks audit", h1: "Backlinks audit" });
    expect(byPath.get("/blog/x")!.terms).toContain("backlinks audit");
    expect(run.pagesCrawled).toBe(5);

    const links = await repo.listBacklinks(h.db, ws, { websiteId: site.id });
    const got = links.map((l) => ({ from: new URL(l.sourceUrl).pathname, to: new URL(l.targetUrl).pathname, nofollow: l.nofollow, anchor: l.anchorText, kind: l.sourceKind })).sort((x, y) => x.to.localeCompare(y.to));
    expect(got).toEqual([
      { from: "/nofollow-page", to: "/", nofollow: true, anchor: "home", kind: "competitor" }, // meta nofollow applies
      { from: "/blog/y", to: "/about", nofollow: false, anchor: "about them", kind: "competitor" },
      { from: "/blog/x", to: "/guides/robots", nofollow: false, anchor: "a great robots guide", kind: "competitor" },
      { from: "/blog/x", to: "/pricing", nofollow: true, anchor: "their pricing", kind: "competitor" },
    ]);
    for (const l of links) expect(l).toMatchObject({ sourceId: c.id, lastCrawlId: run.id, lostAt: null });

    // Budget was charged with the real page count.
    expect((await repo.budgetsFor(h.db, ws)).find((b) => b.kind === "crawl_pages")!.used).toBe(5);

    // Topic overlap with the user's own crawl.
    const b = await propose(h.db, { workspaceId: ws, operation: "crawl.website", input: { websiteId: site.id }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    const ownCrawl = ((await repo.getAction(h.db, ws, b.id))!.result as { crawlId: string }).crawlId;
    const ownPages = (await repo.allPageSnapshots(h.db, ws, ownCrawl)).map((r) => r.snapshot as CrawlPage).filter((p) => p.extract && p.status === 200)
      .map((p) => ({ url: p.finalUrl, terms: pageTerms({ title: p.extract!.title, h1: p.extract!.h1, text: p.extract!.text }) }));
    const o = topicOverlap(ownPages, pages.filter((p) => p.terms.length).map((p) => ({ url: p.finalUrl, terms: p.terms })));
    expect(o.shared.map((r) => r.term)).toContain("robots");
    expect(o.shared.find((r) => r.term === "robots")).toMatchObject({ competitorPages: 2 });
    expect(o.competitorOnly.map((r) => r.term)).toContain("backlinks");
    expect(o.ownOnly.map((r) => r.term)).toContain("sitemap");
  });

  it("marks a link lost only when its source page was fetched again without it", async () => {
    const s = await seedWorkspace(h);
    const ws = s.workspace.id;
    const site = await repo.createWebsite(h.db, ws, { projectId: s.project.id, url: `${own.origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
    const c = await repo.createCompetitor(h.db, ws, { websiteId: site.id, url: `${comp.origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
    await propose(h.db, { workspaceId: ws, operation: "crawl.competitor", input: { competitorId: c.id }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    expect(await repo.listBacklinks(h.db, ws, { websiteId: site.id, state: "active" })).toHaveLength(4);

    // The competitor removes its link to /guides/robots; the next crawl may fetch only two pages.
    const saved = compTable["/blog/x"]!;
    compTable["/blog/x"] = page("Backlinks audit", para("Backlinks audit, rewritten.") + `<a rel="nofollow" href="${own.origin}/pricing">their pricing</a>`);
    try {
      await h.db.update(repo.schema.competitors).set({ crawlMaxPages: 2 }).where(eq(repo.schema.competitors.id, c.id));
      await propose(h.db, { workspaceId: ws, operation: "crawl.competitor", input: { competitorId: c.id }, trigger: "user", principal: owner(s.user.id) });
      await drain();
    } finally {
      compTable["/blog/x"] = saved;
    }
    const all = await repo.listBacklinks(h.db, ws, { websiteId: site.id });
    const state = Object.fromEntries(all.map((l) => [new URL(l.targetUrl).pathname, l.lostAt ? "lost" : "active"]));
    // /blog/x was fetched again: the removed link is lost, the kept one stays active.
    expect(state).toEqual({ "/guides/robots": "lost", "/pricing": "active", "/about": "active", "/": "active" });
    // /blog/y and /nofollow-page were not fetched within the budget of 2, so their links keep their state.
    const latest = (await repo.latestCompetitorCrawl(h.db, ws, c.id))!;
    expect(latest.pagesCrawled).toBe(2);
    expect(all.find((l) => l.targetUrl.endsWith("/about"))!.lastCrawlId).not.toBe(latest.id);
    expect(all.find((l) => l.targetUrl.endsWith("/pricing"))!.lastCrawlId).toBe(latest.id);
  });

  it("records links between the workspace's own websites, and keeps workspaces apart", async () => {
    const s = await seedWorkspace(h);
    const ws = s.workspace.id;
    const site = await repo.createWebsite(h.db, ws, { projectId: s.project.id, url: `${own.origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
    const sis = await repo.createWebsite(h.db, ws, { projectId: s.project.id, url: `${sister.origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
    await propose(h.db, { workspaceId: ws, operation: "crawl.website", input: { websiteId: sis.id }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    const links = await repo.listBacklinks(h.db, ws, { websiteId: site.id });
    expect(links.map((l) => ({ kind: l.sourceKind, sourceId: l.sourceId, to: new URL(l.targetUrl).pathname, anchor: l.anchorText }))).toEqual([{ kind: "website", sourceId: sis.id, to: "/pricing", anchor: "our partner's pricing" }]);

    const other = await seedWorkspace(h);
    expect(await repo.listBacklinks(h.db, other.workspace.id)).toEqual([]);
    expect(await repo.listCompetitors(h.db, other.workspace.id)).toEqual([]);
    const c = await repo.createCompetitor(h.db, ws, { websiteId: site.id, url: `${comp.origin}/` });
    expect(await repo.getCompetitor(h.db, other.workspace.id, c.id)).toBeNull();
    expect(await repo.deleteCompetitor(h.db, other.workspace.id, c.id)).toBe(false);
    expect(await repo.deleteCompetitor(h.db, ws, c.id)).toBe(true);
  });

  it("refuses a competitor crawl to a private address unless the competitor allows it", async () => {
    const s = await seedWorkspace(h);
    const ws = s.workspace.id;
    const site = await repo.createWebsite(h.db, ws, { projectId: s.project.id, url: `${own.origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
    const c = await repo.createCompetitor(h.db, ws, { websiteId: site.id, url: `${comp.origin}/`, crawlDelayMs: 0 });
    const before = comp.hits.length;
    const a = await propose(h.db, { workspaceId: ws, operation: "crawl.competitor", input: { competitorId: c.id }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    expect((await repo.getAction(h.db, ws, a.id))!.status).toBe("failed");
    expect(comp.hits.length).toBe(before);
    const runs = await repo.listCompetitorCrawls(h.db, ws, c.id);
    expect(runs.every((r) => r.status === "failed" && /non-public address/.test(r.error ?? ""))).toBe(true);
  });
});
