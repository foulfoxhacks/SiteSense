/**
 * JavaScript rendering against local fixture sites only.
 *
 * Browser tests run when SITESENSE_TEST_RENDER=1 (CI sets it in one job after installing Chromium
 * into a cached PLAYWRIGHT_BROWSERS_PATH). With the flag set, a missing Chromium fails the run
 * instead of skipping. Without the flag, the "Chromium missing" path is tested instead: the crawl
 * still succeeds and says rendering was unavailable.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { crawl } from "@sitesense/crawling";
import { createRenderer, rendererStatus, type Renderer } from "@sitesense/renderer";
import { propose, runOnce } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "./helpers";
import { startRouteSite, type FixtureSite } from "./fixtures/site";

const RENDER = process.env.SITESENSE_TEST_RENDER === "1";
const html = (body: string, head = "") => `<!doctype html><html><head><title>Shell</title>${head}</head><body>${body}</body></html>`;

let site: FixtureSite;
let other: FixtureSite;
let h: repo.DbHandle;

beforeAll(async () => {
  // A second local server stands in for "another host": the renderer must not reach it unless allowed.
  other = await startRouteSite(() => ({
    "/secret.js": { status: 200, headers: { "content-type": "text/javascript" }, body: "document.body.insertAdjacentHTML('beforeend', '<p id=leak>internal data</p>');" },
  }));
  site = await startRouteSite((origin) => ({
    "/robots.txt": { status: 200, headers: { "content-type": "text/plain" }, body: "User-agent: *\nAllow: /\n" },
    "/": {
      status: 200, headers: { "content-type": "text/html" },
      body: html(`<h1>Loading</h1><div id="app"></div><script src="/app.js"></script>`),
    },
    "/app.js": {
      status: 200, headers: { "content-type": "text/javascript" },
      body: `
        document.title = "Rendered title";
        document.querySelector("h1").textContent = "Rendered heading";
        const m = document.createElement("meta"); m.name = "description"; m.content = "Set by script"; document.head.appendChild(m);
        fetch("/api/items").then((r) => r.json()).then((items) => {
          document.getElementById("app").innerHTML = items.map((i) => '<a href="' + i + '">' + i + '</a>').join(" ");
        });`,
    },
    "/api/items": { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(["/js-only-page"]) },
    "/js-only-page": { status: 200, headers: { "content-type": "text/html" }, body: html("<h1>Only reachable through script</h1><p>Body text for the page.</p>") },
    "/redirector": { status: 200, headers: { "content-type": "text/html" }, body: html(`<h1>Before</h1><script>location.href = "${origin}/js-only-page";</script>`) },
    "/probe": {
      status: 200, headers: { "content-type": "text/html" },
      body: html(`<h1>Probe</h1>
        <script src="${other.origin}/secret.js"></script>
        <script>
          try { new WebSocket("ws://127.0.0.1:9/socket"); } catch (e) {}
          for (let i = 0; i < 30; i++) fetch("/api/items?n=" + i).catch(() => {});
          fetch("file:///etc/passwd").catch(() => {});
        </script>`),
    },
  }));
  h = await freshDb();
});
afterAll(async () => {
  await site.close();
  await other.close();
  await h.close();
});

describe.runIf(RENDER)("renderer (headless Chromium)", () => {
  let r: Renderer;
  beforeAll(async () => {
    const status = await rendererStatus();
    if (!status.available) throw new Error(`SITESENSE_TEST_RENDER=1 but rendering is unavailable: ${status.reason}`);
    r = await createRenderer({ allowPrivateNetwork: true, timeoutMs: 10_000 });
  });
  afterAll(async () => { await r?.close(); });

  it("renders a script-built page, with the document served from the fetched HTML", async () => {
    const before = site.hits.filter((x) => x === "/").length;
    const shell = await (await fetch(`${site.origin}/`)).text();
    const out = await r.render(`${site.origin}/`, shell);
    expect(out.error).toBeNull();
    expect(out.html).toContain("<title>Rendered title</title>");
    expect(out.html).toContain("Rendered heading");
    expect(out.html).toContain('<a href="/js-only-page">');
    expect(out.requests).toBe(2); // app.js and /api/items, fetched by SiteSense
    expect(site.hits.filter((x) => x === "/").length).toBe(before + 1); // only our own fetch above; the browser did not fetch the document
  });

  it("refuses navigations away, WebSockets and non-http schemes, and enforces the request cap", async () => {
    const capped = await createRenderer({ allowPrivateNetwork: true, timeoutMs: 10_000, maxRequests: 5 });
    try {
      const out = await capped.render(`${site.origin}/probe`, await (await fetch(`${site.origin}/probe`)).text());
      expect(out.truncated).toBe(true);
      expect(out.requests).toBe(5);
      expect(out.blocked.some((b) => b.reason === "WebSocket")).toBe(true);
      expect(out.blocked.some((b) => b.reason === "Request budget for this page used up")).toBe(true);
      const red = await capped.render(`${site.origin}/redirector`, await (await fetch(`${site.origin}/redirector`)).text());
      expect(red.blocked).toContainEqual({ url: `${site.origin}/js-only-page`, reason: "Navigation away from the page" });
      expect(red.html).toContain("Before");
    } finally {
      await capped.close();
    }
  });

  it("blocks private-network requests made by page scripts unless the site allows them", async () => {
    const strict = await createRenderer({ allowPrivateNetwork: false, timeoutMs: 10_000 });
    const hitsBefore = other.hits.length;
    try {
      // The page itself is given to the renderer (as the crawler would after its own checks);
      // its scripts point at a loopback host, which the SSRF guard must refuse.
      const out = await strict.render("https://public.example.test/probe", (await (await fetch(`${site.origin}/probe`)).text()));
      expect(out.html).not.toContain("internal data");
      expect(out.blocked.some((b) => b.url === `${other.origin}/secret.js` && b.reason.startsWith("Blocked:"))).toBe(true);
      expect(other.hits.length).toBe(hitsBefore);
    } finally {
      await strict.close();
    }
    const open = await r.render(`${site.origin}/probe`, await (await fetch(`${site.origin}/probe`)).text());
    expect(open.html).toContain("internal data");
  });

  it("crawls links that only exist after rendering, up to the render page budget", async () => {
    const plain = await crawl({ startUrl: `${site.origin}/`, allowPrivateNetwork: true, perHostDelayMs: 0, maxPages: 10 });
    expect(plain.pages.map((p) => new URL(p.url).pathname)).not.toContain("/js-only-page");
    const res = await crawl({ startUrl: `${site.origin}/`, allowPrivateNetwork: true, perHostDelayMs: 0, maxPages: 10, render: { render: (u, x) => r.render(u, x), maxPages: 1 } });
    const paths = res.pages.map((p) => new URL(p.url).pathname);
    expect(paths).toContain("/js-only-page");
    expect(res.rendered).toEqual({ pages: 1, failed: 0 });
    const home = res.pages.find((p) => new URL(p.url).pathname === "/")!;
    expect(home.extract?.title).toBe("Rendered title");
    expect(home.rendering).toMatchObject({ requests: 2, error: null });
    expect(res.pages.find((p) => new URL(p.url).pathname === "/js-only-page")!.rendering).toBeUndefined(); // budget of 1 used
  });

  it("runs through crawl.website when the website opts in, and counts the render budget", async () => {
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${site.origin}/`, allowPrivateNetwork: true, crawlMaxPages: 10, crawlDelayMs: 0, renderJs: true, renderMaxPages: 1 });
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: { kind: "user", id: s.user.id, role: "owner" } });
    while (await runOnce(h.db, "render-worker", 60_000));
    const done = await repo.getAction(h.db, s.workspace.id, a.id);
    expect(done?.status).toBe("succeeded");
    const [c] = await repo.listCrawls(h.db, s.workspace.id, w.id, 1);
    expect(c!.rendering).toEqual({ requested: true, available: true, rendered: 1, failed: 0 });
    // The rendered home page revealed /js-only-page, which the plain fetch crawl cannot find.
    expect((await repo.listPages(h.db, s.workspace.id, c!.id, { limit: 50 })).rows.map((p) => new URL(p.url).pathname)).toContain("/js-only-page");
    const budget = (await repo.budgetsFor(h.db, s.workspace.id)).find((b) => b.kind === "render_pages");
    expect(budget?.used).toBe(1);
  });
});

describe("rendering without the website opting in, or without Chromium", () => {
  it("does not render unless the website opts in", async () => {
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${site.origin}/`, allowPrivateNetwork: true, crawlMaxPages: 5, crawlDelayMs: 0 });
    await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: { kind: "user", id: s.user.id, role: "owner" } });
    while (await runOnce(h.db, "render-worker", 60_000));
    const [c] = await repo.listCrawls(h.db, s.workspace.id, w.id, 1);
    expect(c).toMatchObject({ status: "succeeded", rendering: null });
    const pages = await repo.allPageSnapshots(h.db, s.workspace.id, c!.id);
    expect(pages.some((p) => (p.snapshot as { rendering?: unknown }).rendering)).toBe(false);
    expect((await repo.budgetsFor(h.db, s.workspace.id)).find((b) => b.kind === "render_pages")).toMatchObject({ limit: 1000, used: 0 });
  });

  it.runIf(!RENDER)("still crawls when Chromium is not installed, and says rendering was unavailable", async () => {
    const status = await rendererStatus();
    if (status.available) return; // Chromium present locally: the render suite covers this machine.
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${site.origin}/`, allowPrivateNetwork: true, crawlMaxPages: 5, crawlDelayMs: 0, renderJs: true });
    await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: { kind: "user", id: s.user.id, role: "owner" } });
    while (await runOnce(h.db, "render-worker", 60_000));
    const [c] = await repo.listCrawls(h.db, s.workspace.id, w.id, 1);
    expect(c).toMatchObject({ status: "succeeded", rendering: { requested: true, available: false, rendered: 0 } });
    expect((c!.rendering as { reason: string }).reason).toMatch(/not installed|could not start/);
    const [job] = await h.db.select().from(repo.schema.jobs).where(eq(repo.schema.jobs.workspaceId, s.workspace.id));
    expect(job?.status).toBe("succeeded");
  });
});
