/**
 * Phase E1 (cycle 28): the Execution Fabric with several real worker PROCESSES against one
 * PostgreSQL database. Each worker is `tests/fixtures/fabric-worker.ts`, the production runWorker
 * loop with test job types that record their side effects in `e1_effects`.
 *
 *  1. Contention: 4 workers, 230 jobs (some in concurrency groups), enqueued concurrently from
 *     several connection pools with idempotency keys. Every job runs and commits exactly once,
 *     concurrency limits hold across processes, and only one worker holds the scheduler lease.
 *  2. Hard termination: a worker is killed (SIGKILL; TerminateProcess on Windows) in the middle of
 *     a job. After the lease expires another worker takes the job; it commits once, nothing is
 *     lost or doubled, and the other jobs are unaffected.
 *  3. Stale worker: a worker whose event loop is blocked past its lease resumes while another
 *     worker holds the reclaimed job. Its fenced write and its completion are both refused.
 *  4. Email (cycle 30): a notification is emailed by a worker process, over STARTTLS with sign-in,
 *     to a local SMTP sink. Only the sink on 127.0.0.1 receives mail; nothing leaves the machine.
 *  5. Plugins (cycle 32): a worker process loads the example plugin isolated (its own child process),
 *     crawls a local fixture site through AutoPilot, stores the plugin's finding with the built-in
 *     ones, and reports the decision and health in plugin_status; on stop it removes its report.
 *
 * PostgreSQL only (PGlite is single-process).
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { propose, SCHEDULER_LEASE } from "@sitesense/autopilot";
import { startStaticServer } from "@sitesense/adapters";
import { connectProvider } from "@sitesense/integrations";
import { startSmtpSink, sinkBody, sinkHeader } from "./fixtures/smtp-sink";
import { TEST_TLS_CERT } from "./fixtures/test-tls";
import { copyProject, removeDir } from "./fixtures/projects";
import { freshDb, seedWorkspace, TEST_PG_URL } from "./helpers";

const ROOT = resolve(import.meta.dirname, "..");
const dataDir = mkdtempSync(join(tmpdir(), "ss-e1-workers-"));
afterAll(async () => { await removeDir(dataDir); });

interface Worker { id: string; child: ChildProcess; output: string[]; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }
const running: Worker[] = [];
afterEach(async () => {
  // Never leave a worker behind, whatever the test did.
  for (const w of running.splice(0)) {
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill("SIGKILL");
    await w.exited;
  }
});

function startWorker(url: string, id: string, opts: { leaseMs: number; types?: string[]; env?: Record<string, string> }): Promise<Worker> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", DATABASE_URL: url, WORKER_ID: id, LEASE_MS: String(opts.leaseMs), POLL_MS: "50",
    SITESENSE_DATA_DIR: join(dataDir, id), SITESENSE_LOG_LEVEL: "info", SITESENSE_DB_POOL: "4",
  };
  if (opts.types) env.E1_TYPES = opts.types.join(",");
  Object.assign(env, opts.env ?? {});
  for (const k of ["SYSTEMROOT", "ESBUILD_BINARY_PATH", "TEMP", "TMP", "SITESENSE_ALLOW_PRIVATE_NETWORK"]) if (process.env[k]) env[k] = process.env[k]!;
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

async function setup() {
  const h = await freshDb();
  await h.db.execute(sql`CREATE TABLE e1_effects (id bigserial PRIMARY KEY, job_id uuid NOT NULL, worker text NOT NULL, attempt int NOT NULL, kind text NOT NULL, ckey text, started_at timestamptz NOT NULL, finished_at timestamptz NOT NULL)`);
  const s = await seedWorkspace(h);
  return { h, ws: s.workspace.id };
}

type Effect = { job_id: string; worker: string; attempt: number; kind: string; ckey: string | null; started_at: Date; finished_at: Date };
const effects = async (h: repo.DbHandle) => (await h.db.execute<Effect>(sql`SELECT job_id, worker, attempt, kind, ckey, started_at, finished_at FROM e1_effects ORDER BY id`)).rows;
const jobsOf = async (h: repo.DbHandle, ws: string) => (await repo.listJobs(h.db, ws, 10_000)).filter((j) => j.type.startsWith("e1."));

describe.skipIf(!TEST_PG_URL)("Execution Fabric with worker processes on PostgreSQL", () => {
  it("4 processes, 230 jobs enqueued concurrently: each job commits exactly once and concurrency limits hold", async () => {
    const { h, ws } = await setup();
    const pools = [h, ...(await Promise.all([1, 2, 3].map(() => repo.openDatabase(h.url))))];
    try {
      const workers = await Promise.all(["w1", "w2", "w3", "w4"].map((id) => startWorker(h.url, id, { leaseMs: 10_000 })));
      // Every job is enqueued by all four pools at once with the same idempotency key.
      const specs: Array<{ key: string; payload: { sleepMs: number; ckey?: string }; ckey?: string; limit?: number }> = [];
      for (let i = 0; i < 170; i++) specs.push({ key: `plain-${i}`, payload: { sleepMs: (i * 7) % 25 } });
      for (let g = 0; g < 4; g++) for (let i = 0; i < 10; i++) specs.push({ key: `g${g}-${i}`, payload: { sleepMs: 30, ckey: `group-${g}` }, ckey: `group-${g}`, limit: 1 });
      for (let i = 0; i < 20; i++) specs.push({ key: `pair-${i}`, payload: { sleepMs: 40, ckey: "pair" }, ckey: "pair", limit: 2 });
      const enqueued = await Promise.all(specs.flatMap((s) => pools.map((p) => repo.enqueueJob(p.db, ws, "e1.effect", s.payload, { idempotencyKey: s.key, concurrencyKey: s.ckey, concurrencyLimit: s.limit }))));
      expect(new Set(enqueued.map((j) => j.id)).size).toBe(specs.length);

      await waitFor("all jobs finished", async () => (await jobsOf(h, ws)).every((j) => j.status === "succeeded"), 120_000);
      const jobs = await jobsOf(h, ws);
      expect(jobs).toHaveLength(specs.length);
      expect(jobs.every((j) => j.attempts === 1 && j.lockedBy === null)).toBe(true);

      const all = await effects(h);
      const commits = all.filter((e) => e.kind === "commit");
      const perJob = new Map<string, number>();
      for (const c of commits) perJob.set(c.job_id, (perJob.get(c.job_id) ?? 0) + 1);
      expect(perJob.size).toBe(specs.length);
      expect([...perJob.values()].every((n) => n === 1)).toBe(true);
      // The job's stored result names the worker that committed it.
      const byJob = new Map(commits.map((c) => [c.job_id, c.worker]));
      expect(jobs.every((j) => (j.result as { worker: string }).worker === byJob.get(j.id))).toBe(true);

      // Work was spread across processes.
      const perWorker = new Map<string, number>();
      for (const c of commits) perWorker.set(c.worker, (perWorker.get(c.worker) ?? 0) + 1);
      expect(perWorker.size).toBeGreaterThanOrEqual(3);

      // Concurrency keys across processes: limit 1 groups never overlap; the pair group never exceeds 2.
      // Intervals use the database server's clock: JavaScript clocks of separate processes on Windows
      // can disagree by a few milliseconds, which once showed a false overlap.
      const maxOverlap = (rows: Effect[]) => {
        const ev = rows.flatMap((r) => [[new Date(r.started_at).getTime(), 1], [new Date(r.finished_at).getTime(), -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let cur = 0, max = 0;
        for (const [, d] of ev) { cur += d; max = Math.max(max, cur); }
        return max;
      };
      for (let g = 0; g < 4; g++) {
        const rows = commits.filter((c) => c.ckey === `group-${g}`);
        expect(rows).toHaveLength(10);
        expect(new Set(rows.map((r) => r.worker)).size).toBeGreaterThanOrEqual(1);
        expect(maxOverlap(rows)).toBe(1);
      }
      expect(maxOverlap(commits.filter((c) => c.ckey === "pair"))).toBeLessThanOrEqual(2);

      // Exactly one worker holds the scheduler lease.
      const leases = await h.db.execute<{ holder: string }>(sql`SELECT holder FROM leases WHERE name = ${SCHEDULER_LEASE}`);
      expect(leases.rows).toHaveLength(1);
      expect(workers.map((w) => w.id)).toContain(leases.rows[0]!.holder);
      const registered = (await repo.listWorkers(h.db)).filter((w) => w.state === "running").map((w) => w.id).sort();
      expect(registered).toEqual(["w1", "w2", "w3", "w4"]);

      // A graceful stop marks the workers stopped and releases the scheduler lease.
      for (const w of workers) w.child.kill("SIGTERM");
      if (process.platform !== "win32") {
        // Windows has no SIGTERM delivery to child processes (kill() terminates them), so the
        // graceful path is only checked where signals exist.
        await Promise.all(workers.map((w) => w.exited));
        expect((await repo.listWorkers(h.db)).filter((w) => ["w1", "w2", "w3", "w4"].includes(w.id)).every((w) => w.state === "stopped")).toBe(true);
        expect((await h.db.execute(sql`SELECT 1 FROM leases WHERE name = ${SCHEDULER_LEASE} AND expires_at > now()`)).rows).toHaveLength(0);
      }
    } finally {
      for (const p of pools.slice(1)) await p.close();
      await h.close();
    }
  }, 180_000);

  it("a worker killed mid-job: the job is taken over after the lease expires and commits exactly once", async () => {
    const { h, ws } = await setup();
    try {
      const a = await startWorker(h.url, "victim", { leaseMs: 2000 });
      const hang = await repo.enqueueJob(h.db, ws, "e1.hang", {}, { maxAttempts: 3 });
      await waitFor("victim started the job", async () => (await effects(h)).some((e) => e.job_id === hang.id && e.worker === "victim"));
      // Other work queued behind it.
      const quick = await Promise.all(Array.from({ length: 30 }, (_, i) => repo.enqueueJob(h.db, ws, "e1.effect", { sleepMs: 5 }, { idempotencyKey: `q${i}` })));
      const killedAt = Date.now();
      a.child.kill("SIGKILL");
      const exit = await a.exited;
      expect(exit.code === null ? exit.signal : "exited normally").toBe("SIGKILL");
      expect((await repo.getJob(h.db, ws, hang.id))!.lockedBy).toBe("victim"); // the dead worker still holds the lease
      await Promise.all(["b1", "b2"].map((id) => startWorker(h.url, id, { leaseMs: 2000 })));

      await waitFor("all jobs finished", async () => (await jobsOf(h, ws)).every((j) => j.status === "succeeded"), 90_000);
      const job = (await repo.getJob(h.db, ws, hang.id))!;
      expect(job.attempts).toBe(2);
      expect(job.finishedAt!.getTime() - killedAt).toBeGreaterThanOrEqual(1000); // waited for the lease
      const rows = (await effects(h)).filter((e) => e.job_id === hang.id);
      expect(rows.filter((e) => e.kind === "attempt").map((e) => [e.worker === "victim", e.attempt])).toEqual([[true, 1], [false, 2]]);
      const commits = rows.filter((e) => e.kind === "commit");
      expect(commits).toHaveLength(1);
      expect(commits[0]!.worker).not.toBe("victim");
      expect((job.result as { worker: string }).worker).toBe(commits[0]!.worker);

      const quickCommits = (await effects(h)).filter((e) => e.kind === "commit" && quick.some((q) => q.id === e.job_id));
      expect(quickCommits).toHaveLength(30);
      expect(new Set(quickCommits.map((e) => e.job_id)).size).toBe(30);
      expect(quickCommits.some((e) => e.worker === "victim")).toBe(false);
      expect((await jobsOf(h, ws)).filter((j) => j.status !== "succeeded")).toEqual([]);
    } finally {
      await h.close();
    }
  }, 150_000);

  it("a worker stalled past its lease cannot commit or complete while another worker holds the job", async () => {
    const { h, ws } = await setup();
    const gate = join(dataDir, `gate-${Date.now()}`);
    const release = join(dataDir, `release-${Date.now()}`);
    try {
      // Each stalled worker accepts only its own variant, so we know who claims what.
      const fenced = await repo.enqueueJob(h.db, ws, "e1.block", { gate, release });
      const sFenced = await startWorker(h.url, "stalled-fenced", { leaseMs: 1500, types: ["e1.block"] });
      await waitFor("fenced job claimed", async () => (await effects(h)).some((e) => e.job_id === fenced.id));
      const plain = await repo.enqueueJob(h.db, ws, "e1.block-plain", { gate, release });
      const sPlain = await startWorker(h.url, "stalled-plain", { leaseMs: 1500, types: ["e1.block-plain"] });
      await waitFor("plain job claimed", async () => (await effects(h)).some((e) => e.job_id === plain.id));
      // Healthy workers reclaim both jobs once the stalled workers' leases lapse, and hold them.
      await Promise.all(["healthy-1", "healthy-2"].map((id) => startWorker(h.url, id, { leaseMs: 10_000 })));
      await waitFor("both jobs reclaimed", async () => (await effects(h)).filter((e) => e.kind === "attempt" && e.attempt === 2).length === 2);
      const attempts = (await effects(h)).filter((e) => e.kind === "attempt");
      expect(attempts.filter((e) => e.attempt === 1).map((e) => [e.job_id, e.worker])).toEqual([[fenced.id, "stalled-fenced"], [plain.id, "stalled-plain"]]);
      expect(attempts.filter((e) => e.attempt === 2).every((e) => e.worker.startsWith("healthy-"))).toBe(true);

      // The stalled workers resume while the healthy workers still hold the jobs.
      writeFileSync(gate, "");
      await waitFor("stalled workers noticed the lost lease", async () => sFenced.output.some((l) => l.includes("job.lease-lost")) && sPlain.output.some((l) => l.includes("job.result-discarded")), 30_000);
      for (const j of [fenced, plain]) {
        const job = (await repo.getJob(h.db, ws, j.id))!;
        expect(job.status).toBe("running");
        expect(job.lockedBy).toMatch(/^healthy-/);
      }
      expect((await effects(h)).filter((e) => e.kind === "commit")).toEqual([]);

      writeFileSync(release, "");
      await waitFor("both jobs finished", async () => (await Promise.all([fenced, plain].map((j) => repo.getJob(h.db, ws, j.id)))).every((j) => j!.status === "succeeded"));
      const holders = new Map(attempts.filter((e) => e.attempt === 2).map((e) => [e.job_id, e.worker]));
      for (const j of [fenced, plain]) {
        const job = (await repo.getJob(h.db, ws, j.id))!;
        expect(job.attempts).toBe(2);
        expect(job.result).toEqual({ worker: holders.get(j.id), attempt: 2 });
      }
      // The fenced write of the stalled worker was refused: one commit, by the healthy holder.
      expect((await effects(h)).filter((e) => e.kind === "commit").map((e) => [e.job_id, e.worker])).toEqual([[fenced.id, holders.get(fenced.id)]]);
      expect(sFenced.output.some((l) => l.includes("job.lease-lost") && l.includes(fenced.id))).toBe(true);
      expect(sPlain.output.some((l) => l.includes("job.result-discarded") && l.includes(plain.id))).toBe(true);
      // Neither stalled worker recorded a failure or retry for a job it no longer held.
      expect([...sFenced.output, ...sPlain.output].some((l) => l.includes("job.failed"))).toBe(false);
    } finally {
      await h.close();
    }
  }, 120_000);

  it("a worker process emails a notification over STARTTLS with sign-in to a local SMTP sink", async () => {
    const KEY = "e1-email-secret-key-0123456789abcdef01";
    const AUTH = { user: "relay-user", pass: "relay-pass-Secret1" };
    const caFile = join(dataDir, "test-ca.pem");
    writeFileSync(caFile, TEST_TLS_CERT);
    const sink = await startSmtpSink({ tls: "starttls", auth: AUTH });
    const { h, ws } = await setup();
    try {
      const owner = (await repo.firstOwner(h.db, ws))!;
      const r = await connectProvider({ db: h.db, workspaceId: ws, actorId: owner.id, secretKey: KEY, tlsCa: TEST_TLS_CERT }, "smtp", {
        host: "127.0.0.1", port: String(sink.port), security: "starttls", username: AUTH.user, password: AUTH.pass,
        from: "alerts@example.test", recipients: "ops@example.test", events: ["notification.*"], allowPrivateNetwork: "on",
      });
      if (!r.ok) throw new Error(JSON.stringify(r.errors));
      sink.reset(); // the connection check signed in but sent no message
      // The worker trusts the sink's self-signed certificate only through NODE_EXTRA_CA_CERTS, like an
      // operator adding a private CA; it reads the SMTP password with the same secret key.
      await startWorker(h.url, "mailer", { leaseMs: 10_000, env: { SITESENSE_SECRET_KEY: KEY, NODE_EXTRA_CA_CERTS: caFile } });
      await repo.notify(h.db, ws, { kind: "action", severity: "high", title: "Crawl failed: e1.example", body: "Timed out after 3 attempts." });
      await waitFor("email delivered", async () => sink.messages.length > 0, 60_000);
      const m = sink.messages[0]!;
      expect(m).toMatchObject({ from: "alerts@example.test", to: ["ops@example.test"], user: AUTH.user, tls: true });
      expect(sinkHeader(m.raw, "Subject")).toBe("[SiteSense] Crawl failed: e1.example");
      expect(sinkBody(m.raw)).toContain("Timed out after 3 attempts.");
      await waitFor("delivery recorded", async () => (await repo.listEmailDeliveries(h.db, ws))[0]?.d.status === "succeeded", 30_000);
      const [d] = await repo.listEmailDeliveries(h.db, ws);
      expect(d!.d).toMatchObject({ status: "succeeded", attempts: 1, replyCode: 250 });
      expect(sinkHeader(m.raw, "X-SiteSense-Delivery")).toBe(d!.d.id);
      expect(sink.commands.indexOf("STARTTLS")).toBeLessThan(sink.commands.findIndex((c) => c.startsWith("AUTH")));
      expect(sink.messages).toHaveLength(1);
    } finally {
      await sink.close();
      await h.close();
    }
  }, 120_000);

  it("a worker process runs an isolated plugin on a real crawl and reports its decision and health", async () => {
    const base = mkdtempSync(join(dataDir, "plugin-"));
    const pluginDir = join(base, "plugins");
    cpSync(join(ROOT, "examples/plugins/placeholder-text"), join(pluginDir, "placeholder-text"), { recursive: true });
    const policyFile = join(base, "policy.json");
    // Unsigned example, allowed explicitly; CI's Node.js 22 needs the weaker network mode to run it isolated.
    writeFileSync(policyFile, JSON.stringify({ allowUnsigned: true, allowWeakNetworkIsolation: true }));
    const site = await copyProject("static-site", base);
    const about = join(site, "about.html");
    writeFileSync(about, readFileSync(about, "utf8").replace("<head>", "<head><title>Lorem ipsum</title>"));
    writeFileSync(join(site, "robots.txt"), "User-agent: *\nAllow: /\n");
    const server = await startStaticServer(site);
    const h = await freshDb();
    try {
      const s = await seedWorkspace(h);
      const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${server.url}/`, allowPrivateNetwork: true, crawlDelayMs: 0 });
      const worker = await startWorker(h.url, "plugger", { leaseMs: 15_000, env: { SITESENSE_PLUGIN_DIR: pluginDir, SITESENSE_PLUGIN_POLICY: policyFile } });
      const report = await waitFor("plugin report", async () => (await repo.listPluginStatus(h.db)).find((r) => r.processId === "plugger"), 30_000);
      expect(report).toMatchObject({ name: "placeholder-text", processKind: "worker", mode: "isolated" });
      expect(report.decision).toMatch(/^isolated \(own process, permission model/);
      const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: { kind: "user", id: s.user.id, role: "owner" } });
      const done = await waitFor("crawl finished", async () => { const x = await repo.getAction(h.db, s.workspace.id, a.id); return x && ["succeeded", "failed"].includes(x.status) ? x : null; }, 90_000);
      expect(done.status).toBe("succeeded");
      const findings = await repo.listFindings(h.db, s.workspace.id, (done.result as { crawlId: string }).crawlId);
      const mine = findings.filter((f) => f.checkId === "plugin.placeholder-text.title");
      expect(mine).toHaveLength(1);
      expect(mine[0]!.affectedUrls).toEqual([`${server.url}/about`]);
      expect(findings.some((f) => !f.checkId.startsWith("plugin."))).toBe(true);
      // Health is written at most once a second after a change.
      const healthy = await waitFor("health reported", async () => { const r = (await repo.listPluginStatus(h.db)).find((x) => x.processId === "plugger"); return (r?.health as { runs?: number } | null)?.runs ? r : null; }, 15_000);
      expect(healthy.health).toMatchObject({ runs: 1, failures: 0, disabled: false });
      worker.child.kill("SIGTERM");
      const exit = await worker.exited;
      // A graceful stop removes the process's report (on Windows SIGTERM is a hard kill: nothing runs).
      if (process.platform !== "win32") {
        expect(exit.code).toBe(0);
        expect((await repo.listPluginStatus(h.db)).filter((r) => r.processId === "plugger")).toEqual([]);
      }
    } finally {
      await server.close();
      await h.close();
    }
  }, 150_000);
});
