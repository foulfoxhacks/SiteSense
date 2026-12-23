/**
 * Execution Fabric: queue semantics under concurrency. Runs on in-memory PGlite by default and on
 * a real PostgreSQL server when SITESENSE_TEST_PG_URL is set (then every simulated worker has its
 * own connection pool, as separate processes would).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as repo from "@sitesense/database";
import { BACKUP_EXCLUDED, BACKUP_TABLES, type DbHandle } from "@sitesense/database";
import { getTableName, isTable } from "drizzle-orm";
import { freshDb, secondConnection, seedWorkspace } from "./helpers";

let h: DbHandle;
let ws: string;
beforeAll(async () => {
  h = await freshDb();
  ws = (await seedWorkspace(h)).workspace.id;
});
afterAll(async () => { await h.close(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uniq = () => Math.random().toString(36).slice(2);

describe("enqueue", () => {
  it("is idempotent per workspace and key", async () => {
    const key = `k-${uniq()}`;
    const a = await repo.enqueueJob(h.db, ws, "t.idem", {}, { idempotencyKey: key });
    const b = await repo.enqueueJob(h.db, ws, "t.idem", { other: true }, { idempotencyKey: key });
    expect(b.id).toBe(a.id);
    const other = await seedWorkspace(h);
    const c = await repo.enqueueJob(h.db, other.workspace.id, "t.idem", {}, { idempotencyKey: key });
    expect(c.id).not.toBe(a.id);
  });
});

describe("leases and fencing", () => {
  it("discards the result of a worker whose lease expired and was reclaimed", async () => {
    const type = `t.fence.${uniq()}`;
    const j = await repo.enqueueJob(h.db, ws, type, {});
    expect((await repo.claimJob(h.db, "slow", 1, [type]))?.id).toBe(j.id);
    await sleep(20);
    expect((await repo.claimJob(h.db, "fast", 60_000, [type]))?.id).toBe(j.id);
    expect(await repo.heartbeatJob(h.db, j.id, "slow")).toEqual({ held: false, cancelRequested: false });
    expect(await repo.completeJob(h.db, j.id, "slow", { by: "slow" })).toBe(false);
    expect(await repo.failJob(h.db, j.id, "slow", "late failure")).toBeNull();
    expect(await repo.completeJob(h.db, j.id, "fast", { by: "fast" })).toBe(true);
    const done = await repo.getJob(h.db, ws, j.id);
    expect(done).toMatchObject({ status: "succeeded", result: { by: "fast" } });
  });

  it("withJobLease writes only while the lease is held and unexpired, and renews it", async () => {
    const type = `t.fenced.${uniq()}`;
    const j = await repo.enqueueJob(h.db, ws, type, {});
    expect((await repo.claimJob(h.db, "holder", 200, [type]))?.id).toBe(j.id);
    // Held: the write runs and the lease is extended to at least now + leaseMs.
    const v = await repo.withJobLease(h.db, j.id, "holder", 60_000, async (tx) => (await repo.getJob(tx, ws, j.id))!.lockedBy);
    expect(v).toBe("holder");
    expect((await repo.getJob(h.db, ws, j.id))!.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    // Another worker id never passes the fence, and nothing in fn runs.
    let ran = false;
    await expect(repo.withJobLease(h.db, j.id, "intruder", 1000, async () => { ran = true; })).rejects.toBeInstanceOf(repo.LeaseLostError);
    expect(ran).toBe(false);
    // A failing fn rolls back its writes and does not renew.
    await expect(repo.withJobLease(h.db, j.id, "holder", 1000, async (tx) => {
      await repo.notify(tx, ws, { kind: "t", severity: "info", title: `fenced-${j.id}` });
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect((await repo.listNotifications(h.db, ws)).some((n) => n.title === `fenced-${j.id}`)).toBe(false);

    // An expired lease is refused even before anyone reclaims the job.
    const k = await repo.enqueueJob(h.db, ws, type, {});
    expect((await repo.claimJob(h.db, "sleepy", 1, [type]))?.id).toBe(k.id);
    await sleep(20);
    await expect(repo.withJobLease(h.db, k.id, "sleepy", 1000, async () => { ran = true; })).rejects.toBeInstanceOf(repo.LeaseLostError);
    // After a reclaim the new holder passes and the old one keeps failing; a finished job passes for nobody.
    expect((await repo.claimJob(h.db, "next", 60_000, [type]))?.id).toBe(k.id);
    await expect(repo.withJobLease(h.db, k.id, "sleepy", 1000, async () => { ran = true; })).rejects.toBeInstanceOf(repo.LeaseLostError);
    expect(ran).toBe(false);
    expect(await repo.withJobLease(h.db, k.id, "next", 1000, async () => "ok")).toBe("ok");
    expect(await repo.completeJob(h.db, k.id, "next", null)).toBe(true);
    await expect(repo.withJobLease(h.db, k.id, "next", 1000, async () => "late")).rejects.toBeInstanceOf(repo.LeaseLostError);
  });

  it("dead-letters a job whose lease expired on its final attempt instead of retrying forever", async () => {
    const type = `t.reap.${uniq()}`;
    const j = await repo.enqueueJob(h.db, ws, type, {}, { maxAttempts: 1 });
    await repo.claimJob(h.db, "crasher", 1, [type]);
    await sleep(20);
    expect(await repo.claimJob(h.db, "other", 60_000, [type])).toBeNull();
    const reaped = await repo.reapExpiredJobs(h.db);
    expect(reaped.map((r) => r.id)).toContain(j.id);
    expect((await repo.getJob(h.db, ws, j.id))?.status).toBe("dead");
  });
});

describe("cancellation", () => {
  it("cancels queued jobs immediately and running jobs cooperatively", async () => {
    const type = `t.cancel.${uniq()}`;
    const q = await repo.enqueueJob(h.db, ws, type, {});
    expect(await repo.cancelJob(h.db, ws, q.id)).toBe("cancelled");
    const r = await repo.enqueueJob(h.db, ws, type, {});
    await repo.claimJob(h.db, "w", 60_000, [type]);
    expect(await repo.cancelJob(h.db, ws, r.id)).toBe("requested");
    expect(await repo.heartbeatJob(h.db, r.id, "w")).toEqual({ held: true, cancelRequested: true });
    expect(await repo.markJobCancelled(h.db, r.id, "w")).toBe(true);
    expect(await repo.cancelJob(h.db, ws, r.id)).toBe("not-cancellable");
  });
});

describe("concurrency keys", () => {
  it("never runs more jobs with one key than its limit, while other keys proceed", async () => {
    const type = `t.ck.${uniq()}`;
    const key = `host:${uniq()}`;
    await repo.enqueueJob(h.db, ws, type, { n: 1 }, { concurrencyKey: key, concurrencyLimit: 1 });
    await repo.enqueueJob(h.db, ws, type, { n: 2 }, { concurrencyKey: key, concurrencyLimit: 1 });
    await repo.enqueueJob(h.db, ws, type, { n: 3 }, { concurrencyKey: `other:${uniq()}` });
    const a = await repo.claimJob(h.db, "w1", 60_000, [type]);
    const b = await repo.claimJob(h.db, "w2", 60_000, [type]);
    expect((a!.payload as { n: number }).n).toBe(1);
    expect((b!.payload as { n: number }).n).toBe(3);
    expect(await repo.claimJob(h.db, "w3", 60_000, [type])).toBeNull();
    await repo.completeJob(h.db, a!.id, "w1", null);
    expect(((await repo.claimJob(h.db, "w3", 60_000, [type]))!.payload as { n: number }).n).toBe(2);
  });
});

describe("multiple workers", () => {
  it("execute every job exactly once and respect concurrency limits under contention", async () => {
    const type = `t.multi.${uniq()}`;
    const keyed = `site:${uniq()}`;
    const N = 40;
    for (let i = 0; i < N; i++) {
      await repo.enqueueJob(h.db, ws, type, { i }, i % 2 ? { concurrencyKey: keyed, concurrencyLimit: 2 } : {});
    }
    const extra: DbHandle[] = [];
    const conns = h.driver === "postgres" ? [h, ...(await Promise.all([1, 2, 3].map(async () => { const c = await secondConnection(h); extra.push(c); return c; })))] : [h, h, h, h];
    const executed = new Map<number, string[]>();
    let runningKeyed = 0;
    let maxKeyed = 0;
    await Promise.all(conns.map(async (c, w) => {
      const id = `worker-${w}`;
      for (;;) {
        const j = await repo.claimJob(c.db, id, 60_000, [type]);
        if (!j) {
          const left = await c.db.select().from(repo.schema.jobs);
          if (!left.some((x) => x.type === type && (x.status === "queued" || x.status === "running"))) return;
          await sleep(5);
          continue;
        }
        const { i } = j.payload as { i: number };
        executed.set(i, [...(executed.get(i) ?? []), id]);
        if (i % 2) { runningKeyed++; maxKeyed = Math.max(maxKeyed, runningKeyed); }
        await sleep(3);
        if (i % 2) runningKeyed--;
        expect(await repo.completeJob(c.db, j.id, id, { i })).toBe(true);
      }
    }));
    await Promise.all(extra.map((c) => c.close()));
    expect(executed.size).toBe(N);
    for (const [, by] of executed) expect(by.length).toBe(1);
    expect(maxKeyed).toBeLessThanOrEqual(2);
    if (h.driver === "postgres") expect(new Set([...executed.values()].flat()).size).toBeGreaterThan(1);
  });
});

describe("named leases", () => {
  it("have one holder at a time and pass on after expiry", async () => {
    const name = `lease-${uniq()}`;
    expect(await repo.acquireLease(h.db, name, "a", 60_000)).toBe(true);
    expect(await repo.acquireLease(h.db, name, "b", 60_000)).toBe(false);
    expect(await repo.acquireLease(h.db, name, "a", 1)).toBe(true);
    await sleep(20);
    expect(await repo.acquireLease(h.db, name, "b", 60_000)).toBe(true);
    await repo.releaseLease(h.db, name, "a");
    expect(await repo.acquireLease(h.db, name, "a", 60_000)).toBe(false);
  });
});

describe("worker registry", () => {
  it("tracks running, stopped and lost workers", async () => {
    const id = `w-${uniq()}`;
    await repo.registerWorker(h.db, { id, hostname: "test", pid: 1, jobTypes: ["action.execute"], version: "test" });
    await repo.recordWorkerOutcome(h.db, id, true);
    let w = (await repo.listWorkers(h.db)).find((x) => x.id === id)!;
    expect(w).toMatchObject({ state: "running", jobsSucceeded: 1 });
    await h.db.update(repo.schema.workers).set({ lastBeatAt: new Date(Date.now() - repo.WORKER_STALE_MS - 5000) });
    w = (await repo.listWorkers(h.db)).find((x) => x.id === id)!;
    expect(w.state).toBe("lost");
    await repo.stopWorker(h.db, id);
    expect((await repo.listWorkers(h.db)).find((x) => x.id === id)!.state).toBe("stopped");
  });
});

describe("backup coverage", () => {
  it("backs up every table except declared runtime state", () => {
    const tables = Object.values(repo.schema).filter((v) => isTable(v)).map((v) => getTableName(v as never));
    const covered = new Set<string>([...BACKUP_TABLES, ...BACKUP_EXCLUDED]);
    expect(tables.filter((n) => !covered.has(n))).toEqual([]);
  });
});
