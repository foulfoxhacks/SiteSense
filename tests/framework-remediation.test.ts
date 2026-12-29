/**
 * The E5 adapters connected end to end: a site connection of each new kind is saved (detected, under
 * the allowed roots), a change is proposed, approved by its fingerprint, applied by the remediation
 * job, verified, and rolled back to the original bytes. Cloudflare is verified on the live copy
 * served by SiteSense's static server; the source-level adapters by their own read-back (nothing is
 * built). Fixture projects are copied to a temporary folder first.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { startStaticServer, type StaticServer } from "@sitesense/adapters";
import { approveRemediation, proposeRemediation, requestRollback, runOnce, saveSiteConnection, type Person } from "@sitesense/autopilot";
import { createWebsite, freshDb, seedWorkspace } from "./helpers";
import { copyProject, hashTree, PROJECTS_DIR, removeDir, type FixtureProject } from "./fixtures/projects";

const KEY = "framework-remediation-secret-key-0123456789abc";
let h: repo.DbHandle;
let base: string;
let fixtureHash: string;
const servers: StaticServer[] = [];
const prev = { key: process.env.SITESENSE_SECRET_KEY, roots: process.env.SITESENSE_ADAPTER_ROOTS };

beforeAll(async () => {
  fixtureHash = await hashTree(PROJECTS_DIR);
  base = await mkdtemp(join(tmpdir(), "ss-e5-remediation-"));
  await mkdir(join(base, "sites"));
  process.env.SITESENSE_SECRET_KEY = KEY;
  process.env.SITESENSE_ADAPTER_ROOTS = join(base, "sites");
  h = await freshDb();
});
afterAll(async () => {
  for (const s of servers) await s.close();
  await h.close();
  await removeDir(base);
  if (prev.key === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = prev.key;
  if (prev.roots === undefined) delete process.env.SITESENSE_ADAPTER_ROOTS; else process.env.SITESENSE_ADAPTER_ROOTS = prev.roots;
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

const ctx = () => ({ secretKey: KEY, verifyAttempts: 2, verifyDelayMs: 100 });
const drain = async () => {
  for (let i = 0; i < 4; i++) {
    while (await runOnce(h.db, "e5-remediation-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.status, "queued"));
  }
};

async function setup(kind: string, project: FixtureProject, serveSub?: string) {
  const s = await seedWorkspace(h);
  const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
  const root = await copyProject(project, join(base, "sites"));
  let url = "https://fixture.example/";
  if (serveSub) { const server = await startStaticServer(join(root, serveSub)); servers.push(server); url = `${server.url}/`; }
  const site = await createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url, allowPrivateNetwork: true });
  const { detection } = await saveSiteConnection(h.db, s.workspace.id, owner, { websiteId: site.id, kind, root, liveVerify: !!serveSub }, ctx());
  await repo.setBudgetLimit(h.db, s.workspace.id, "remediations", 10);
  return { ws: s.workspace.id, owner, root, site, detection, original: await hashTree(root) };
}

async function applyAndRollBack(t: Awaited<ReturnType<typeof setup>>, ops: unknown[], check: () => Promise<void>, method: RegExp) {
  const { remediation: r } = await proposeRemediation(h.db, t.ws, { kind: "user", id: t.owner.id, role: "owner" }, { websiteId: t.site.id, ops }, ctx());
  expect(r.refused).toEqual([]);
  await drain();
  expect(await hashTree(t.root)).toBe(t.original); // nothing written before approval
  await approveRemediation(h.db, t.ws, t.owner, r.id, r.fingerprint);
  await drain();
  const done = (await repo.getRemediation(h.db, t.ws, r.id))!;
  expect(done.error).toBeNull();
  expect(done).toMatchObject({ status: "applied", verification: { ok: true, method: expect.stringMatching(method) } });
  await check();
  await requestRollback(h.db, t.ws, t.owner, r.id);
  await drain();
  expect((await repo.getRemediation(h.db, t.ws, r.id))!.status).toBe("rolled_back");
  expect(await hashTree(t.root)).toBe(t.original);
}

describe("E5 adapters through the remediation pipeline", () => {
  it("Cloudflare Pages: a page, a redirect and a header, verified on the served copy, then rolled back", async () => {
    const t = await setup("cloudflare", "cloudflare-pages", "site");
    expect(t.detection.ok).toBe(true);
    await applyAndRollBack(t, [
      { kind: "set-title", path: "/about/", value: "About, verified live" },
      { kind: "set-redirect", from: "/team", to: "/about/", status: 301 },
      { kind: "set-header", source: "/drafts/*", name: "X-Robots-Tag", value: "noindex" },
    ], async () => {
      expect(await readFile(join(t.root, "site", "about", "index.html"), "utf8")).toContain("<title>About, verified live</title>");
      expect(await readFile(join(t.root, "site", "_redirects"), "utf8")).toContain("/team /about/ 301");
    }, /live re-fetch/);
  });

  it("Nuxt: useSeoMeta and routeRules, verified by the adapter's read-back, then rolled back", async () => {
    const t = await setup("nuxt", "nuxt-app");
    await applyAndRollBack(t, [
      { kind: "set-meta-description", path: "/", value: "Verified through the pipeline" },
      { kind: "set-header", source: "/admin/*", name: "X-Robots-Tag", value: "noindex" },
    ], async () => {
      expect(await readFile(join(t.root, "pages", "index.vue"), "utf8")).toContain("description: 'Verified through the pipeline'");
    }, /adapter read-back/);
  });

  for (const [kind, project, op] of [
    ["astro", "astro-site", { kind: "set-title", path: "/about", value: "About (pipeline)" }],
    ["sveltekit", "sveltekit-app", { kind: "set-title", path: "/about", value: "About (pipeline)" }],
    ["express", "express-app", { kind: "set-title", path: "/about", value: "About (pipeline)" }],
    ["nextjs", "nextjs-full", { kind: "set-title", path: "/", value: "Home (pipeline)" }],
  ] as const) {
    it(`${kind}: a title change is applied, read back and rolled back`, async () => {
      const t = await setup(kind, project);
      await applyAndRollBack(t, [op], async () => {
        const { getAdapterFactory } = await import("@sitesense/adapters");
        const a = await getAdapterFactory(kind)!.open({ root: t.root }, { siteUrl: t.site.url });
        expect((await a.readPage(op.path))!.title).toBe(op.value);
      }, /adapter read-back/);
    });
  }
});
