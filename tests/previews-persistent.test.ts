/**
 * Phase E3: Digital Twin previews that survive their worker. Previews are rows in `previews`, held by
 * one worker under a lease and a fencing token. These tests run in one process on PGlite and simulate
 * a dead worker by stopping its server without cleanup and letting its lease lapse (what a hard kill
 * leaves behind). tests/previews-processes.test.ts kills a real worker process on PostgreSQL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { closeAllPreviews, closePreview, getPreview, listPreviews, startStaticServer, twinsDir, type StaticServer } from "@sitesense/adapters";
import { previewKeeperTick, proposeRemediation, reap, requestPreview, runOnce, saveSiteConnection, type Person } from "@sitesense/autopilot";
import { createLogger } from "@sitesense/core";
import { createWebsite, freshDb, seedWorkspace } from "./helpers";
import { copyProject, hashTree, PROJECTS_DIR, removeDir } from "./fixtures/projects";

const KEY = "previews-test-secret-key-0123456789abcdef0123";
const ROBOTS = "User-agent: *\nAllow: /\n";
let h: repo.DbHandle;
let data: string;
let fixtureHash: string;
const servers: StaticServer[] = [];
const prev = { data: process.env.SITESENSE_DATA_DIR, roots: process.env.SITESENSE_ADAPTER_ROOTS, lease: process.env.SITESENSE_PREVIEW_LEASE_MS };

beforeAll(async () => {
  fixtureHash = await hashTree(PROJECTS_DIR);
  data = await mkdtemp(join(tmpdir(), "ss-previews-"));
  await mkdir(join(data, "sites"));
  process.env.SITESENSE_DATA_DIR = data;
  process.env.SITESENSE_PREVIEW_LEASE_MS = "60000";
  delete process.env.SITESENSE_ADAPTER_ROOTS;
});
// Keeper ticks look at every workspace (a worker serves all of them), so each test gets its own database.
beforeEach(async () => { await closeAllPreviews(); process.env.SITESENSE_DATA_DIR = data; h = await freshDb(); });
afterEach(async () => { await closeAllPreviews(); await h.close(); });
afterAll(async () => {
  for (const s of servers) await s.close();
  await removeDir(data);
  for (const [k, v] of [["SITESENSE_DATA_DIR", prev.data], ["SITESENSE_ADAPTER_ROOTS", prev.roots], ["SITESENSE_PREVIEW_LEASE_MS", prev.lease]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

const log = createLogger({ component: "previews-test" });
const run = async (worker: string) => { while (await runOnce(h.db, worker, 60_000, undefined, log)); };
const row = async (ws: string, id: string) => (await repo.getPreviewRecord(h.db, ws, id))!;
const summary = async (ws: string, id: string) => (await repo.getRemediation(h.db, ws, id))!.preview as Record<string, unknown> & { previewId: string; status: string; url?: string; takenOver?: { mode: string; by: string; sameAddress: boolean }; reason?: string; generation: number; adoptions: number };
const isDir = async (p: string) => !!(await stat(p).catch(() => null))?.isDirectory();
/** What a hard kill leaves: no server, the copy on disk, a lease nobody renews (made to lapse now). */
async function killHolder(ws: string, previewId: string) {
  await closePreview(previewId, { keepFolder: true });
  await h.db.update(repo.schema.previews).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(repo.schema.previews.id, previewId));
  void ws;
}

async function setup() {
  const s = await seedWorkspace(h);
  const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
  const root = await copyProject("static-site", join(data, "sites"));
  const server = await startStaticServer(root);
  servers.push(server);
  const site = await createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${server.url}/`, allowPrivateNetwork: true });
  await saveSiteConnection(h.db, s.workspace.id, owner, { websiteId: site.id, kind: "static", root, liveVerify: false }, { secretKey: KEY });
  const { remediation: r } = await proposeRemediation(h.db, s.workspace.id, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-robots-txt", content: ROBOTS }] }, { secretKey: KEY });
  return { ws: s.workspace.id, owner, root, site, r, original: await hashTree(root) };
}
async function readyPreview(worker = "worker-a") {
  const x = await setup();
  await requestPreview(h.db, x.ws, x.owner, x.r.id);
  await run(worker);
  const sum = await summary(x.ws, x.r.id);
  return { ...x, previewId: sum.previewId, first: await row(x.ws, sum.previewId) };
}

describe("persistent previews", () => {
  it("records a served preview in the database, held by its worker under a lease and a fencing token", async () => {
    const { ws, r, previewId, first, root, original } = await readyPreview();
    expect(first).toMatchObject({ status: "ready", kind: "served", holder: "worker-a", host: hostname(), generation: 1, adoptions: 0, fingerprint: r.fingerprint });
    expect(first.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(first.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.dir!.startsWith(twinsDir())).toBe(true);
    expect(await isDir(first.dir!)).toBe(true);
    expect(await (await fetch(`${first.url}/robots.txt`)).text()).toBe(ROBOTS);
    expect(await summary(ws, r.id)).toMatchObject({ status: "ready", kind: "served", url: first.url, previewId, generation: 1, adoptions: 0 });
    expect(getPreview(previewId)).toMatchObject({ generation: 1, url: first.url });
    expect(await hashTree(root)).toBe(original);
    // The keeper renews this worker's lease and keeps serving.
    const t = await previewKeeperTick(h.db, "worker-a");
    expect(t).toMatchObject({ renewed: 1, closedLocally: 0, released: 0, adoptionsQueued: 0 });
  });

  it("a worker on the same host takes over a preview whose worker died and serves the same copy again (re-adopted)", async () => {
    const { ws, r, previewId, first } = await readyPreview("worker-a");
    await killHolder(ws, previewId);
    await expect(fetch(`${first.url}/`)).rejects.toThrow();
    // Any worker's keeper queues the adoption; exactly one adoption job per generation.
    expect((await previewKeeperTick(h.db, "worker-b")).adoptionsQueued).toBe(1);
    expect((await previewKeeperTick(h.db, "worker-c")).adoptionsQueued).toBe(1);
    expect((await repo.listJobs(h.db, ws, 100)).filter((j) => j.type === "remediation.preview" && (j.payload as { adopt?: unknown }).adopt)).toHaveLength(1);
    await run("worker-b");
    const now = await row(ws, previewId);
    expect(now).toMatchObject({ status: "ready", holder: "worker-b", generation: 2, adoptions: 1, contentHash: first.contentHash });
    expect(now.dir).not.toBe(first.dir);
    expect(await isDir(first.dir!)).toBe(false); // moved, not copied
    expect(await isDir(now.dir!)).toBe(true);
    expect(await (await fetch(`${now.url}/robots.txt`)).text()).toBe(ROBOTS);
    expect(await summary(ws, r.id)).toMatchObject({ status: "ready", url: now.url, generation: 2, adoptions: 1, takenOver: { mode: "re-adopted", by: "worker-b" }, kind: "served" });
    // The audit result survived the takeover.
    expect(((await summary(ws, r.id)).resolved as Array<{ checkId: string }>).map((f) => f.checkId)).toContain("robots.homepage-blocked");
    expect((await repo.remediationAuditTrail(h.db, ws, r.id)).map((e) => e.action)).toContain("remediation.preview-adopted");
  });

  it("a worker with another data folder re-creates the copy and checks it hashes to the audited content (re-created); the dead worker's copy is swept", async () => {
    const { ws, previewId, first } = await readyPreview("worker-a");
    const baseA = twinsDir();
    await killHolder(ws, previewId);
    const otherData = await mkdtemp(join(tmpdir(), "ss-previews-b-"));
    process.env.SITESENSE_DATA_DIR = otherData;
    try {
      await previewKeeperTick(h.db, "worker-b");
      await run("worker-b");
      const now = await row(ws, previewId);
      expect(now).toMatchObject({ status: "ready", holder: "worker-b", generation: 2, contentHash: first.contentHash });
      expect(now.dir!.startsWith(twinsDir())).toBe(true);
      expect((await summary(ws, now.remediationId)).takenOver).toMatchObject({ mode: "re-created" });
      expect(await (await fetch(`${now.url}/robots.txt`)).text()).toBe(ROBOTS);
      // The old copy lies in the dead worker's folder; that folder's next keeper sweep deletes it.
      expect(await isDir(first.dir!)).toBe(true);
      process.env.SITESENSE_DATA_DIR = data;
      expect(twinsDir()).toBe(baseA);
      const swept = await previewKeeperTick(h.db, "worker-a", { sweep: true });
      expect(swept.swept).toBeGreaterThanOrEqual(1);
      expect(await isDir(first.dir!)).toBe(false);
    } finally {
      process.env.SITESENSE_DATA_DIR = data;
      await closeAllPreviews();
      await removeDir(otherData);
    }
  });

  it("fails the takeover, with the reason, when the project changed since the preview was audited", async () => {
    const { ws, r, previewId, root } = await readyPreview("worker-a");
    await killHolder(ws, previewId);
    await removeDir(((await row(ws, previewId)).dir)!); // the copy is gone too (another host)
    await writeFile(join(root, "about.html"), "<!doctype html><title>Edited by hand</title>");
    await previewKeeperTick(h.db, "worker-b");
    await run("worker-b");
    expect(await row(ws, previewId)).toMatchObject({ status: "failed", holder: null, error: expect.stringMatching(/differs from the one that was audited/) });
    expect(await summary(ws, r.id)).toMatchObject({ status: "failed", reason: expect.stringMatching(/Request a new preview/) });
    expect(listPreviews()).toEqual([]);
    expect((await readdir(twinsDir())).filter((n) => n.startsWith(r.id.slice(0, 8)))).toEqual([]);
  });

  it("a worker that lost its preview cannot write to it, and stops serving it at its next keeper tick", async () => {
    const { ws, previewId, first } = await readyPreview("worker-a");
    // worker-a stalls: its lease lapses but its server keeps running.
    await h.db.update(repo.schema.previews).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(repo.schema.previews.id, previewId));
    const otherData = await mkdtemp(join(tmpdir(), "ss-previews-c-"));
    process.env.SITESENSE_DATA_DIR = otherData;
    try {
      await previewKeeperTick(h.db, "worker-b");
      // worker-b re-creates the preview under generation 2 (it replaces the same id in this test process's registry).
      await run("worker-b");
      const adopted = await row(ws, previewId);
      expect(adopted).toMatchObject({ holder: "worker-b", generation: 2 });
      // worker-a's fenced writes with generation 1 change nothing.
      expect(await repo.updatePreviewFenced(h.db, ws, previewId, "worker-a", 1, { url: "http://127.0.0.1:1" })).toBeNull();
      expect(await repo.endPreviewFenced(h.db, ws, previewId, "worker-a", 1, "closed", "stale")).toBeNull();
      expect(await repo.renewPreviewLeases(h.db, "worker-a", 60_000)).toEqual([]);
      // The fencing token, not the worker id, decides: the same worker id with an older generation (a
      // restarted process that still thinks it holds generation 1) is refused too.
      expect(await repo.updatePreviewFenced(h.db, ws, previewId, "worker-b", 1, { url: "http://127.0.0.1:1" })).toBeNull();
      expect(await repo.endPreviewFenced(h.db, ws, previewId, "worker-b", 1, "closed", "stale")).toBeNull();
      expect(await repo.releasePreviewLease(h.db, ws, previewId, "worker-b", 1)).toBe(false);
      // A preview whose holder is alive cannot be taken over, not even with the right generation.
      expect(await repo.claimPreviewForAdoption(h.db, ws, previewId, 2, "worker-c", hostname(), 60_000)).toBeNull();
      expect(await row(ws, previewId)).toMatchObject({ status: "ready", holder: "worker-b", generation: 2, url: adopted.url });
      // Once worker-b's lease lapses, a claim succeeds and clears worker-b's address and folder at once, so
      // nobody is sent to a dead server while the new holder makes its copy (it read them before claiming).
      await h.db.update(repo.schema.previews).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(repo.schema.previews.id, previewId));
      expect(await repo.claimPreviewForAdoption(h.db, ws, previewId, 2, "worker-c", hostname(), 60_000)).toMatchObject({ holder: "worker-c", generation: 3, adoptions: 2, status: "ready", url: null, dir: null, port: adopted.port });
      await closePreview(previewId, { keepFolder: true });
    } finally {
      process.env.SITESENSE_DATA_DIR = data;
    }
    // A keeper tick in a process that serves a generation it no longer holds closes it: simulate worker-a
    // still serving generation 1 by re-registering it under that generation.
    const { openPreview } = await import("@sitesense/adapters");
    const stale = join(twinsDir(), "stale-gen1");
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, "index.html"), "<title>old</title>");
    await openPreview(twinsDir(), stale, { max: 5, ttlMs: 60_000, id: previewId, generation: 1 });
    const t = await previewKeeperTick(h.db, "worker-a");
    expect(t.closedLocally).toBe(1);
    expect(getPreview(previewId)).toBeNull();
    expect(await isDir(stale)).toBe(false);
    void first;
    await removeDir(otherData);
  });

  it("expires previews at their time limit: the server stops, the copy is deleted and the summary says so", async () => {
    const { ws, r, previewId, first } = await readyPreview("worker-a");
    await h.db.update(repo.schema.previews).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.previews.id, previewId));
    const t = await previewKeeperTick(h.db, "worker-a");
    expect(t.expired).toBe(1);
    expect(await row(ws, previewId)).toMatchObject({ status: "expired", holder: null, url: null });
    expect(getPreview(previewId)).toBeNull();
    expect(await isDir(first.dir!)).toBe(false);
    await expect(fetch(`${first.url}/`)).rejects.toThrow();
    expect(await summary(ws, r.id)).toMatchObject({ status: "expired", url: null });
    // An expired preview is never adopted.
    expect((await previewKeeperTick(h.db, "worker-b")).adoptionsQueued).toBe(0);
  });

  it("leaves an expired preview to its live holder, which expires it at its own next tick", async () => {
    const { ws, previewId } = await readyPreview("worker-a");
    await h.db.update(repo.schema.previews).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.previews.id, previewId));
    expect((await previewKeeperTick(h.db, "worker-b")).expired).toBe(0);
    expect(await row(ws, previewId)).toMatchObject({ status: "ready", holder: "worker-a" });
    expect((await previewKeeperTick(h.db, "worker-a")).expired).toBe(1);
  });

  it("expires a dead worker's preview too and deletes its copy when it is on this host's folder", async () => {
    const { ws, previewId, first } = await readyPreview("worker-a");
    await killHolder(ws, previewId);
    await h.db.update(repo.schema.previews).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.previews.id, previewId));
    expect((await previewKeeperTick(h.db, "worker-b")).expired).toBe(1);
    expect(await row(ws, previewId)).toMatchObject({ status: "expired" });
    expect(await isDir(first.dir!)).toBe(false);
  });

  it("sweeps copies that no active preview names and keeps the ones that do", async () => {
    const { ws, previewId, first } = await readyPreview("worker-a");
    const leftover = join(twinsDir(), "leftover-0001");
    await mkdir(join(leftover, "blog"), { recursive: true });
    await writeFile(join(leftover, "index.html"), "x");
    const t = await previewKeeperTick(h.db, "worker-a", { sweep: true });
    expect(t.swept).toBeGreaterThanOrEqual(1);
    expect(await isDir(leftover)).toBe(false);
    expect(await isDir(first.dir!)).toBe(true);
    expect(await row(ws, previewId)).toMatchObject({ status: "ready" });
    // A copy another worker on this host is building (named in the database, not served by this process) is kept too.
    const other = await setup();
    const { preview: building } = await repo.createPreviewRecord(h.db, other.ws, { remediationId: other.r.id, fingerprint: other.r.fingerprint, requestedBy: null, ttlMs: 60_000 });
    const inProgress = join(twinsDir(), "in-progress-0002");
    await mkdir(inProgress, { recursive: true });
    await h.db.update(repo.schema.previews).set({ status: "building", holder: "worker-z", host: hostname(), dir: inProgress, leaseUntil: new Date(Date.now() + 60_000) }).where(eq(repo.schema.previews.id, building.id));
    await previewKeeperTick(h.db, "worker-a", { sweep: true });
    expect(await isDir(inProgress)).toBe(true);
  });

  it("a restarted process with the same worker id hands back the previews it no longer serves, then takes them over", async () => {
    const { ws, previewId, first } = await readyPreview("worker-a");
    // The process restarted quickly: the database still shows worker-a's lease, but nothing is served.
    await closePreview(previewId, { keepFolder: true });
    const t = await previewKeeperTick(h.db, "worker-a");
    expect(t.released).toBe(1);
    expect(t.adoptionsQueued).toBe(1);
    await run("worker-a");
    const now = await row(ws, previewId);
    expect(now).toMatchObject({ status: "ready", holder: "worker-a", generation: 2, adoptions: 1 });
    expect(await (await fetch(`${now.url}/robots.txt`)).text()).toBe(ROBOTS);
    expect(await isDir(first.dir!)).toBe(false);
  });

  it("a worker killed while building: the job is retried by another worker, which replaces the dead attempt's copy", async () => {
    const x = await setup();
    const job = await requestPreview(h.db, x.ws, x.owner, x.r.id);
    const previewId = (job.payload as { previewId: string }).previewId;
    // The dead worker claimed the job and the preview, named its copy and started copying.
    const claimed = await repo.claimJob(h.db, "dead-worker", 1, ["remediation.preview"]);
    expect(claimed?.id).toBe(job.id);
    const b = await repo.claimPreviewForBuild(h.db, x.ws, previewId, "dead-worker", hostname(), 1);
    const deadDir = join(twinsDir(), `${x.r.id.slice(0, 8)}-deadbeef0000`);
    await repo.updatePreviewFenced(h.db, x.ws, previewId, "dead-worker", b!.generation, { dir: deadDir });
    await mkdir(deadDir, { recursive: true });
    await writeFile(join(deadDir, "index.html"), "half");
    await new Promise((res) => setTimeout(res, 50)); // both leases lapse
    await run("worker-b");
    const now = await row(x.ws, previewId);
    expect(now).toMatchObject({ status: "ready", holder: "worker-b", generation: 2 });
    expect((await repo.getJob(h.db, x.ws, job.id))!).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(await isDir(deadDir)).toBe(false);
    expect(await (await fetch(`${now.url}/robots.txt`)).text()).toBe(ROBOTS);
  });

  it("a build whose job runs out of attempts is marked failed by the reaper", async () => {
    const x = await setup();
    const job = await requestPreview(h.db, x.ws, x.owner, x.r.id);
    const previewId = (job.payload as { previewId: string }).previewId;
    await h.db.update(repo.schema.jobs).set({ status: "running", attempts: 3, lockedBy: "dead", lockedUntil: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.id, job.id));
    await reap(h.db, log);
    expect(await row(x.ws, previewId)).toMatchObject({ status: "failed", error: expect.stringMatching(/ran out of attempts/) });
    expect(await summary(x.ws, x.r.id)).toMatchObject({ status: "failed" });
  });

  it("a new preview of the same change replaces the old one, which stops being served", async () => {
    const { ws, owner, r, previewId, first } = await readyPreview("worker-a");
    await requestPreview(h.db, ws, owner, r.id);
    expect(await row(ws, previewId)).toMatchObject({ status: "closed" });
    await run("worker-a");
    const sum = await summary(ws, r.id);
    expect(sum.previewId).not.toBe(previewId);
    expect(sum.status).toBe("ready");
    expect(getPreview(previewId)).toBeNull();
    expect(await isDir(first.dir!)).toBe(false);
    // Only one preview of this change is served.
    expect(listPreviews().map((p) => p.id)).toEqual([sum.previewId]);
    expect((await h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM previews WHERE remediation_id = ${r.id} AND status = 'ready'`)).rows[0]!.n).toBe(1);
  });
});

describe("previews and backups", () => {
  it("previews are runtime state: excluded from backups, the summary on the remediation is kept", () => {
    expect(repo.BACKUP_EXCLUDED).toContain("previews");
    expect(repo.BACKUP_TABLES).toContain("remediations");
  });
});

void readFile;
