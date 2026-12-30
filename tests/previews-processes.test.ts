/**
 * Phase E3: a Digital Twin preview survives the hard kill of the worker PROCESS serving it, on
 * PostgreSQL, modelled on tests/fabric-processes.test.ts (cycle 28). Workers are
 * tests/fixtures/fabric-worker.ts, the production runWorker loop with its preview keeper.
 *
 *   1. "victim" builds and serves a preview; it is killed (SIGKILL; TerminateProcess on Windows).
 *   2. Its lease lapses; "rescuer", with another data folder, queues the adoption, copies the project
 *      again, applies the change, checks the copy hashes to the audited content and serves it.
 *   3. "victim" restarts with the same id and data folder; its first keeper sweep deletes the copy the
 *      dead process left behind, while the rescuer's copy keeps being served.
 *
 * PostgreSQL only (PGlite is single-process).
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as repo from "@sitesense/database";
import { proposeRemediation, requestPreview, saveSiteConnection, type Person } from "@sitesense/autopilot";
import { startStaticServer } from "@sitesense/adapters";
import { copyProject, removeDir } from "./fixtures/projects";
import { createWebsite, freshDb, seedWorkspace, TEST_PG_URL } from "./helpers";

const ROOT = resolve(import.meta.dirname, "..");
const KEY = "previews-processes-secret-key-0123456789abcdef";
const ROBOTS = "User-agent: *\nAllow: /\n# previewed\n";
const dataDir = mkdtempSync(join(tmpdir(), "ss-e3-workers-"));
const sites = join(dataDir, "sites");
mkdirSync(sites);
const prevRoots = process.env.SITESENSE_ADAPTER_ROOTS;
process.env.SITESENSE_ADAPTER_ROOTS = sites; // the connection is saved from this process too
afterAll(async () => {
  if (prevRoots === undefined) delete process.env.SITESENSE_ADAPTER_ROOTS; else process.env.SITESENSE_ADAPTER_ROOTS = prevRoots;
  await removeDir(dataDir);
});

interface Worker { id: string; child: ChildProcess; output: string[]; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }
const running: Worker[] = [];
afterEach(async () => {
  for (const w of running.splice(0)) {
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill("SIGKILL");
    await w.exited;
  }
});

function startWorker(url: string, id: string, dataFolder: string): Promise<Worker> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", DATABASE_URL: url, WORKER_ID: id, LEASE_MS: "3000", POLL_MS: "50", E1_TYPES: "e1.effect",
    SITESENSE_DATA_DIR: dataFolder, SITESENSE_ADAPTER_ROOTS: sites, SITESENSE_SECRET_KEY: KEY, SITESENSE_PREVIEW_LEASE_MS: "1500",
    SITESENSE_LOG_LEVEL: "info", SITESENSE_DB_POOL: "4",
  };
  for (const k of ["SYSTEMROOT", "ESBUILD_BINARY_PATH", "TEMP", "TMP"]) if (process.env[k]) env[k] = process.env[k]!;
  const tsx = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const child = spawn(process.execPath, ["--import", tsx, join(ROOT, "tests/fixtures/fabric-worker.ts")], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.once("exit", (code, signal) => res({ code, signal })));
  const w: Worker = { id, child, output, exited };
  running.push(w);
  return new Promise((res, rej) => {
    const onData = (b: Buffer) => {
      for (const line of b.toString("utf8").split("\n")) if (line.trim()) output.push(line);
      if (output.some((l) => l.startsWith("READY "))) res(w);
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    void exited.then((x) => rej(new Error(`worker ${id} exited early (${x.code ?? x.signal}): ${output.slice(-5).join(" | ")}`)));
  });
}

async function waitFor<T>(what: string, fn: () => Promise<T | false | null | undefined>, ms = 90_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const reachable = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };

describe.skipIf(!TEST_PG_URL)("persistent previews with worker processes on PostgreSQL", () => {
  it("a worker killed while serving a preview: another worker re-creates it, and the restarted worker sweeps its dead copy", async () => {
    const root = await copyProject("static-site", sites);
    const server = await startStaticServer(root);
    const h = await freshDb();
    try {
      const s = await seedWorkspace(h);
      const ws = s.workspace.id;
      const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
      const site = await createWebsite(h.db, ws, { projectId: s.project.id, url: `${server.url}/`, allowPrivateNetwork: true });
      await saveSiteConnection(h.db, ws, owner, { websiteId: site.id, kind: "static", root, liveVerify: false }, { secretKey: KEY });
      const { remediation: r } = await proposeRemediation(h.db, ws, { kind: "user", id: owner.id, role: "owner" }, { websiteId: site.id, ops: [{ kind: "set-robots-txt", content: ROBOTS }] }, { secretKey: KEY });

      const victimData = join(dataDir, "victim");
      const victim = await startWorker(h.url, "victim", victimData);
      await requestPreview(h.db, ws, owner, r.id);
      const first = await waitFor("preview ready on victim", async () => { const p = await repo.latestPreviewFor(h.db, ws, r.id); return p?.status === "ready" ? p : null; }, 90_000);
      expect(first).toMatchObject({ holder: "victim", generation: 1, adoptions: 0, kind: "served" });
      expect(await (await fetch(`${first.url}/robots.txt`)).text()).toBe(ROBOTS);
      expect(existsSync(first.dir!)).toBe(true);

      const killedAt = Date.now();
      victim.child.kill("SIGKILL");
      const exit = await victim.exited;
      expect(exit.code === null ? exit.signal : "exited normally").toBe("SIGKILL");
      expect(await reachable(`${first.url}/robots.txt`)).toBe(false); // the server died with its process
      expect((await repo.getPreviewRecord(h.db, ws, first.id))!.holder).toBe("victim"); // the dead process still holds the lease

      const rescuer = await startWorker(h.url, "rescuer", join(dataDir, "rescuer"));
      const taken = await waitFor("preview taken over", async () => { const p = await repo.getPreviewRecord(h.db, ws, first.id); return p?.holder === "rescuer" && p.status === "ready" && p.url ? p : null; }, 90_000);
      expect(Date.now() - killedAt).toBeGreaterThanOrEqual(1000); // waited for the lease to lapse
      expect(taken).toMatchObject({ generation: 2, adoptions: 1, contentHash: first.contentHash, expiresAt: first.expiresAt });
      expect(taken.dir).not.toBe(first.dir);
      expect(await (await fetch(`${taken.url}/robots.txt`)).text()).toBe(ROBOTS);
      const summary = (await repo.getRemediation(h.db, ws, r.id))!.preview as { status: string; url: string; takenOver: { mode: string; by: string } };
      expect(summary).toMatchObject({ status: "ready", url: taken.url, takenOver: { mode: "re-created", by: "rescuer" } });
      expect((await repo.remediationAuditTrail(h.db, ws, r.id)).map((e) => e.action)).toContain("remediation.preview-adopted");
      // The rescuer keeps renewing it.
      await new Promise((res) => setTimeout(res, 2500));
      const later = (await repo.latestPreviewFor(h.db, ws, r.id))!;
      expect(later).toMatchObject({ holder: "rescuer", generation: 2, leaseValid: true });

      // The dead process left its copy on disk; the same worker restarted sweeps it at its first keeper tick.
      expect(existsSync(first.dir!)).toBe(true);
      await startWorker(h.url, "victim", victimData);
      await waitFor("dead copy swept", async () => !existsSync(first.dir!), 30_000);
      expect((await repo.getPreviewRecord(h.db, ws, first.id))).toMatchObject({ holder: "rescuer", generation: 2, status: "ready" });
      expect(await reachable(`${taken.url}/robots.txt`)).toBe(true);
      expect(rescuer.child.exitCode).toBeNull();
    } finally {
      await server.close();
      await h.close();
    }
  }, 240_000);
});
