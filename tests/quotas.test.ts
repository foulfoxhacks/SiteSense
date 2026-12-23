/**
 * Execution Fabric rate quotas: "at most N job starts per period per key", across all workers.
 * On PostgreSQL the workers use separate connection pools; on PGlite they share one handle.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { freshDb, secondConnection, seedWorkspace, TEST_PG_URL } from "./helpers";

let h: repo.DbHandle;
let ws: string;
const extra: repo.DbHandle[] = [];

beforeAll(async () => {
  h = await freshDb();
  ws = (await seedWorkspace(h)).workspace.id;
});
afterAll(async () => {
  for (const c of extra) await c.close();
  await h.close();
});

const uniq = () => Math.random().toString(36).slice(2, 10);
const claimAll = async (type: string, worker = "w1", db = h.db) => {
  const got: repo.ClaimedJob[] = [];
  for (let j = await repo.claimJob(db, worker, 60_000, [type]); j; j = await repo.claimJob(db, worker, 60_000, [type])) got.push(j);
  return got;
};
const ageClaims = (key: string, ms: number) => h.db.execute(sql`UPDATE job_claims SET claimed_at = claimed_at - (${ms} || ' milliseconds')::interval WHERE rate_key = ${key}`);

describe("rate quotas", () => {
  it("start at most N jobs per period per key; other keys and unkeyed jobs are not held back", async () => {
    const type = `t.${uniq()}`;
    const key = `k:${uniq()}`;
    for (let i = 0; i < 5; i++) await repo.enqueueJob(h.db, ws, type, { i }, { rateKey: key, rateLimit: 2, ratePeriodMs: 60_000 });
    await repo.enqueueJob(h.db, ws, type, { other: true }, { rateKey: `k:${uniq()}`, rateLimit: 1, ratePeriodMs: 60_000 });
    await repo.enqueueJob(h.db, ws, type, { plain: true });
    const got = await claimAll(type);
    expect(got).toHaveLength(4); // 2 for the quota'd key, 1 for the other key, 1 without a key
    for (const j of got) await repo.completeJob(h.db, j.id, "w1", null);
    // The three left are still queued, not failed.
    const left = await h.db.select().from(repo.schema.jobs).where(eq(repo.schema.jobs.type, type));
    expect(left.filter((j) => j.status === "queued")).toHaveLength(3);
    expect(left.filter((j) => j.status === "queued").every((j) => j.attempts === 0)).toBe(true);
  });

  it("allow more once the window has passed", async () => {
    const type = `t.${uniq()}`;
    const key = `k:${uniq()}`;
    for (let i = 0; i < 3; i++) await repo.enqueueJob(h.db, ws, type, { i }, { rateKey: key, rateLimit: 1, ratePeriodMs: 30_000 });
    expect(await claimAll(type)).toHaveLength(1);
    await ageClaims(key, 29_000);
    expect(await claimAll(type)).toHaveLength(0);
    await ageClaims(key, 2_000);
    expect(await claimAll(type)).toHaveLength(1);
  });

  it("count retries as starts", async () => {
    const type = `t.${uniq()}`;
    const key = `k:${uniq()}`;
    const job = await repo.enqueueJob(h.db, ws, type, {}, { rateKey: key, rateLimit: 2, ratePeriodMs: 60_000, maxAttempts: 5 });
    await repo.enqueueJob(h.db, ws, type, { second: true }, { rateKey: key, rateLimit: 2, ratePeriodMs: 60_000 });
    const first = await repo.claimJob(h.db, "w1", 60_000, [type]);
    expect(first!.id).toBe(job.id);
    await repo.failJob(h.db, job.id, "w1", "temporary");
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.id, job.id));
    const retry = await repo.claimJob(h.db, "w1", 60_000, [type]);
    expect(retry).toMatchObject({ id: job.id, attempts: 2 });
    expect(await repo.claimJob(h.db, "w1", 60_000, [type])).toBeNull();
  });

  it("combine with concurrency keys", async () => {
    const type = `t.${uniq()}`;
    const key = `k:${uniq()}`;
    for (let i = 0; i < 4; i++) await repo.enqueueJob(h.db, ws, type, { i }, { rateKey: key, rateLimit: 3, ratePeriodMs: 60_000, concurrencyKey: key, concurrencyLimit: 1 });
    const a = await repo.claimJob(h.db, "w1", 60_000, [type]);
    expect(await repo.claimJob(h.db, "w2", 60_000, [type])).toBeNull(); // concurrency 1
    await repo.completeJob(h.db, a!.id, "w1", null);
    const b = await repo.claimJob(h.db, "w2", 60_000, [type]);
    await repo.completeJob(h.db, b!.id, "w2", null);
    const c = await repo.claimJob(h.db, "w1", 60_000, [type]);
    await repo.completeJob(h.db, c!.id, "w1", null);
    expect(await repo.claimJob(h.db, "w1", 60_000, [type])).toBeNull(); // quota 3 used
  });

  it("hold across several workers claiming at the same time", async () => {
    const type = `t.${uniq()}`;
    const key = `k:${uniq()}`;
    for (let i = 0; i < 40; i++) await repo.enqueueJob(h.db, ws, type, { i }, { rateKey: key, rateLimit: 7, ratePeriodMs: 60_000 });
    const conns = h.driver === "postgres" ? [h, ...(await Promise.all([1, 2, 3].map(async () => { const c = await secondConnection(h); extra.push(c); return c; })))] : [h, h, h, h];
    // Four workers per connection keep claiming concurrently until they find nothing.
    const perWorker = await Promise.all(conns.flatMap((c, w) => [0, 1, 2, 3].map((k) => claimAll(type, `worker-${w}-${k}`, c.db))));
    const ids = perWorker.flat().map((j) => j.id);
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    const counted = (await h.db.execute<{ n: number }>(sql`SELECT count(*)::int n FROM job_claims WHERE rate_key = ${key}`)).rows[0];
    expect(counted).toEqual({ n: 7 });
  });

  it.skipIf(!TEST_PG_URL)("wait for a claim in flight on another connection, then respect its quota", async () => {
    const type = `t.${uniq()}`;
    const key = `k:${uniq()}`;
    await repo.enqueueJob(h.db, ws, type, {}, { rateKey: key, rateLimit: 1, ratePeriodMs: 60_000 });
    const other = await secondConnection(h);
    extra.push(other);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let taken!: () => void;
    const lockTaken = new Promise<void>((r) => (taken = r));
    // Another worker is in the middle of claiming: it holds the claim lock and has recorded a claim for the key.
    const inFlight = other.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${repo.CLAIM_LOCK})`);
      await tx.execute(sql`INSERT INTO job_claims (rate_key) VALUES (${key})`);
      taken();
      await held;
    });
    await lockTaken;
    let settled = false;
    const claim = repo.claimJob(h.db, "w-late", 60_000, [type]).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(settled).toBe(false); // blocked behind the other claim
    release();
    await inFlight;
    expect(await claim).toBeNull(); // the committed claim used the quota
  });

  it("are set for webhook and email deliveries, per connection", async () => {
    const s = await seedWorkspace(h);
    const { webhook } = await repo.createWebhook(h.db, s.workspace.id, { url: "https://hooks.example.test/q", events: ["*"] }, "quota-test-secret-key-0123456789abcdef");
    const smtp = await repo.createIntegration(h.db, s.workspace.id, { provider: "smtp", label: "m", config: { events: ["*"] } }, "quota-test-secret-key-0123456789abcdef");
    await repo.emitEvent(h.db, s.workspace.id, "notification.action", {});
    const jobs = await h.db.select().from(repo.schema.jobs).where(eq(repo.schema.jobs.workspaceId, s.workspace.id));
    expect(jobs.find((j) => j.type === repo.WEBHOOK_JOB)).toMatchObject({ rateKey: `webhook:${webhook.id}`, rateLimit: repo.WEBHOOK_RATE.limit, ratePeriodMs: repo.WEBHOOK_RATE.periodMs });
    expect(jobs.find((j) => j.type === repo.EMAIL_JOB)).toMatchObject({ rateKey: `smtp:${smtp.id}`, rateLimit: repo.EMAIL_RATE.limit, ratePeriodMs: repo.EMAIL_RATE.periodMs });
  });

  it("refuse invalid settings and prune old claim records", async () => {
    await expect(repo.enqueueJob(h.db, ws, "x", {}, { rateKey: "k", rateLimit: 0, ratePeriodMs: 1000 })).rejects.toThrow(/rateLimit/);
    await expect(repo.enqueueJob(h.db, ws, "x", {}, { rateKey: "k", rateLimit: 1, ratePeriodMs: repo.MAX_RATE_PERIOD_MS + 1 })).rejects.toThrow(/ratePeriodMs/);
    const key = `k:${uniq()}`;
    await h.db.insert(repo.schema.jobClaims).values([{ rateKey: key, claimedAt: new Date(Date.now() - repo.MAX_RATE_PERIOD_MS - 60_000) }, { rateKey: key }]);
    await repo.reapExpiredJobs(h.db);
    expect(await h.db.select().from(repo.schema.jobClaims).where(eq(repo.schema.jobClaims.rateKey, key))).toHaveLength(1);
  });
});
