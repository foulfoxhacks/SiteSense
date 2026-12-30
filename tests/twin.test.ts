/** Digital Twin previews: confined copies, capped and expiring preview servers, and before/after audits of a remediation on the copy. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import {
  closeAllPreviews, confinedFetch, copyToTwin, listPreviews, openPreview, removeTwin, startStaticServer, sweepTwins, twinsDir, type StaticServer,
} from "@sitesense/adapters";
import { proposeRemediation, requestPreview, runOnce, saveSiteConnection, type Person } from "@sitesense/autopilot";
import { createWebsite, freshDb, seedWorkspace } from "./helpers";
import { copyProject, hashTree, PROJECTS_DIR, removeDir } from "./fixtures/projects";

const KEY = "twin-test-secret-key-0123456789abcdef0123456789";
let h: repo.DbHandle;
let data: string;
let fixtureHash: string;
const servers: StaticServer[] = [];
const prev = { data: process.env.SITESENSE_DATA_DIR, roots: process.env.SITESENSE_ADAPTER_ROOTS };

beforeAll(async () => {
  fixtureHash = await hashTree(PROJECTS_DIR);
  data = await mkdtemp(join(tmpdir(), "ss-twin-"));
  await mkdir(join(data, "sites"));
  process.env.SITESENSE_DATA_DIR = data;
  delete process.env.SITESENSE_ADAPTER_ROOTS;
  h = await freshDb();
});
afterAll(async () => {
  await closeAllPreviews();
  for (const s of servers) await s.close();
  await h.close();
  await removeDir(data);
  if (prev.data === undefined) delete process.env.SITESENSE_DATA_DIR; else process.env.SITESENSE_DATA_DIR = prev.data;
  if (prev.roots !== undefined) process.env.SITESENSE_ADAPTER_ROOTS = prev.roots;
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

describe("twin copies", () => {
  it("copies the project without links, dot files or build folders, and deletes only inside the twins folder", async () => {
    const src = await copyProject("static-site", join(data, "sites"));
    const outside = await mkdtemp(join(tmpdir(), "ss-twin-outside-"));
    await writeFile(join(outside, "secret.txt"), "outside");
    await symlink(outside, join(src, "linked"), "junction");
    await mkdir(join(src, "node_modules", "x"), { recursive: true });
    await writeFile(join(src, "node_modules", "x", "a.js"), "x");
    await writeFile(join(src, ".env"), "SECRET=1");
    const base = twinsDir();
    const t = await copyToTwin(src, base, "abc");
    const top = (await readdir(t.dir)).sort();
    expect(top).toEqual(["about.html", "blog", "img", "index.html", "robots.txt"]);
    expect(t.skippedLinks).toBe(1);
    expect(await readFile(join(t.dir, "index.html"), "utf8")).toBe(await readFile(join(src, "index.html"), "utf8"));
    await expect(copyToTwin(src, base, "big", { files: 2, bytes: 1e9 })).rejects.toThrow(/larger than the twin limit/);
    expect((await readdir(base)).filter((n) => n.startsWith("big-"))).toEqual([]);
    await expect(removeTwin(base, outside)).rejects.toThrow(/outside the twins folder/);
    await expect(removeTwin(base, base)).rejects.toThrow(/outside the twins folder/);
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside");
    await removeTwin(base, t.dir);
    await removeDir(outside);
  });

  it("caps open previews, closes them after their time limit and sweeps old copies", async () => {
    const src = await copyProject("static-site", join(data, "sites"));
    const base = twinsDir();
    const a = await copyToTwin(src, base, "cap-a"), b = await copyToTwin(src, base, "cap-b");
    const pa = await openPreview(base, a.dir, { max: 1, ttlMs: 300 });
    expect(pa.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(`${pa.url}/`)).status).toBe(200);
    await expect(openPreview(base, b.dir, { max: 1, ttlMs: 300 })).rejects.toThrow(/most allowed/);
    await expect(openPreview(base, src, { max: 5, ttlMs: 300 })).rejects.toThrow(/only twin folders/);
    await new Promise((r) => setTimeout(r, 600));
    expect(listPreviews()).toEqual([]);
    await expect(fetch(`${pa.url}/`)).rejects.toThrow();
    expect(await readdir(base)).not.toContain(a.dir.split(/[\\/]/).pop());
    // b was never served: an old leftover is swept, a fresh one is kept.
    const fresh = await copyToTwin(src, base, "fresh");
    const old = new Date(Date.now() - 3600_000);
    await utimes(b.dir, old, old);
    expect(await sweepTwins(base, 60_000)).toBe(1);
    expect(await readdir(base)).toEqual([fresh.dir.split(/[\\/]/).pop()]);
    await removeTwin(base, fresh.dir);
  });

  it("crawls of a preview never leave its origin", async () => {
    const f = confinedFetch("http://127.0.0.1:1");
    await expect(f("https://example.com/sitemap.xml")).rejects.toThrow(/outside the preview/);
    await expect(f("http://127.0.0.1:2/")).rejects.toThrow(/outside the preview/);
  });
});

describe("remediation previews", () => {
  async function setup(project: "static-site" | "nextjs-app" = "static-site") {
    const s = await seedWorkspace(h);
    const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
    const root = await copyProject(project, join(data, "sites"));
    const server = await startStaticServer(root);
    servers.push(server);
    const site = await createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${server.url}/`, allowPrivateNetwork: true });
    await saveSiteConnection(h.db, s.workspace.id, owner, { websiteId: site.id, kind: project === "nextjs-app" ? "nextjs" : "static", root, liveVerify: false }, { secretKey: KEY });
    return { s, ws: s.workspace.id, owner, site, root, original: await hashTree(root) };
  }
  const run = async () => { while (await runOnce(h.db, "twin-worker", 60_000)); };
  type P = { status: string; kind?: string; url?: string; resolved?: Array<{ checkId: string }>; introduced?: Array<{ checkId: string }>; revealed?: Array<{ checkId: string }>; pagesBefore?: number; pagesAfter?: number; reason?: string; pages?: Array<{ path: string; before: { title: string | null }; after: { title: string | null } }> };

  it("shows the before/after audit of a change on a served copy and leaves the project alone", async () => {
    const { ws, owner, site, root, original } = await setup();
    const { remediation: r } = await proposeRemediation(h.db, ws, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" }] }, { secretKey: KEY });
    await requestPreview(h.db, ws, owner, r.id);
    await run();
    const p = (await repo.getRemediation(h.db, ws, r.id))!.preview as P;
    expect(p).toMatchObject({ status: "ready", kind: "served" });
    // robots.txt blocked everything before; after the change the copy is crawlable.
    expect(p.resolved!.map((f) => f.checkId)).toContain("robots.homepage-blocked");
    // Pages robots.txt hid before were not audited; their problems existed already.
    const revealed = p.revealed!;
    expect(revealed.map((f) => f.checkId)).toEqual(expect.arrayContaining(["meta.title-multiple", "a11y.img-alt-missing"]));
    expect(p.introduced!.map((f) => f.checkId).filter((c) => c === "meta.title-multiple" || c === "a11y.img-alt-missing")).toEqual([]);
    expect(p.pagesAfter!).toBeGreaterThan(p.pagesBefore!);
    expect(await (await fetch(`${p.url}/robots.txt`)).text()).toBe("User-agent: *\nAllow: /\n");
    expect(await hashTree(root)).toBe(original);
    expect((await repo.getRemediation(h.db, ws, r.id))!.status).toBe("awaiting_approval");

    const { remediation: bad } = await proposeRemediation(h.db, ws, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" }, { kind: "set-robots-meta", path: "/", value: "noindex" }] }, { secretKey: KEY });
    await requestPreview(h.db, ws, owner, bad.id);
    await run();
    expect(((await repo.getRemediation(h.db, ws, bad.id))!.preview as P).introduced!.map((f) => f.checkId)).toContain("indexability.homepage-noindex");
    expect(await hashTree(root)).toBe(original);
  });

  it("stops when the project changed since the plan was made", async () => {
    const { ws, owner, site, root } = await setup();
    const { remediation: r } = await proposeRemediation(h.db, ws, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Planned" }] }, { secretKey: KEY });
    await writeFile(join(root, "index.html"), "<html><head><title>Edited by hand</title></head></html>");
    await requestPreview(h.db, ws, owner, r.id);
    await run();
    const failed = (await repo.getRemediation(h.db, ws, r.id))!.preview as { status: string; reason: string; previewId: string };
    expect(failed).toMatchObject({ status: "failed", reason: expect.stringMatching(/changed since this plan was made \(index\.html\)/) });
    // Nothing is served and no copy is left (previews are named by their database id since Phase E3).
    expect(listPreviews().filter((p) => p.id === failed.previewId)).toEqual([]);
    expect(await repo.getPreviewRecord(h.db, ws, failed.previewId)).toMatchObject({ status: "failed", holder: null });
    expect((await readdir(twinsDir())).filter((n) => n.startsWith(`${r.id.slice(0, 8)}-`))).toEqual([]);
  });

  it("never fetches from another host while crawling the copy, nor from the live site", async () => {
    const { ws, owner, site, original, root } = await setup();
    const hits: string[] = [];
    const other = http.createServer((req, res) => { hits.push(req.url ?? ""); res.writeHead(200, { "content-type": "application/xml" }); res.end("<urlset/>"); });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
    const port = (other.address() as { port: number }).port;
    try {
      const live = await fetch(`${site.url}robots.txt`);
      expect(live.status).toBe(200);
      const { remediation: r } = await proposeRemediation(h.db, ws, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-robots-txt", content: `User-agent: *\nAllow: /\nSitemap: http://127.0.0.1:${port}/sitemap.xml\nSitemap: ${site.url}sitemap.xml\n` }] }, { secretKey: KEY });
      await requestPreview(h.db, ws, owner, r.id);
      await run();
      expect(((await repo.getRemediation(h.db, ws, r.id))!.preview as P).status).toBe("ready");
      expect(hits).toEqual([]);
      expect(await hashTree(root)).toBe(original);
    } finally { await new Promise((r) => other.close(() => r(undefined))); }
  });

  it("previews Next.js at source level, refuses viewers and applied changes", async () => {
    const { s, ws, owner, site, root, original } = await setup("nextjs-app");
    const { remediation: r } = await proposeRemediation(h.db, ws, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-title", path: "/about", value: "About us" }] }, { secretKey: KEY });
    const [u] = await h.db.insert(repo.schema.users).values({ email: `v-${Math.random()}@example.test`, name: "V" }).returning();
    await h.db.insert(repo.schema.memberships).values({ workspaceId: s.workspace.id, userId: u!.id, role: "viewer" });
    await expect(requestPreview(h.db, ws, { id: u!.id, role: "viewer", name: "V" }, r.id)).rejects.toMatchObject({ code: "forbidden" });
    await requestPreview(h.db, ws, owner, r.id);
    await run();
    const p = (await repo.getRemediation(h.db, ws, r.id))!.preview as P;
    expect(p).toMatchObject({ status: "ready", kind: "source" });
    expect(p.pages).toEqual([{ path: "/about", before: expect.objectContaining({ title: "Fixture App" }), after: expect.objectContaining({ title: "About us" }) }]);
    expect(await hashTree(root)).toBe(original);
    await h.db.update(repo.schema.remediations).set({ status: "applied" }).where(eq(repo.schema.remediations.id, r.id));
    await expect(requestPreview(h.db, ws, owner, r.id)).rejects.toMatchObject({ code: "conflict" });
  });
});
