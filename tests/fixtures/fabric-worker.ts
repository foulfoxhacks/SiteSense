/**
 * A real worker process for tests/fabric-processes.test.ts: the production `runWorker` loop
 * (claims, leases, heartbeats, fencing, retries) against PostgreSQL, with test job types added.
 * Each handler records its side effects in `e1_effects`, a table the test creates:
 *   kind 'attempt'  written when a handler starts (unfenced: shows how often work was executed)
 *   kind 'commit'   the side effect proper, written through ctx.fenced (or unfenced when asked)
 *
 * Environment: DATABASE_URL, WORKER_ID, LEASE_MS, POLL_MS, E1_TYPES (comma-separated test types
 * this worker accepts; default all).
 *
 * Job types:
 *   e1.effect  {sleepMs, ckey?}     sleep, then commit through the fence
 *   e1.hang    {}                   attempt 1 waits (heartbeating) until the process is killed
 *   e1.block   {gate, release}      attempt 1 blocks the event loop (no heartbeats, so the lease lapses)
 *                                   until the file `gate` exists; later attempts wait (heartbeating)
 *                                   until the file `release` exists. Then commit through the fence.
 *   e1.block-plain {gate, release}  the same without a fenced write: only the completion is fenced
 */
import * as repo from "@sitesense/database";
import { JOB_HANDLERS, JOB_TYPES, runWorker, type JobHandler } from "@sitesense/autopilot";
import { sql } from "drizzle-orm";
import { existsSync } from "node:fs";

const workerId = process.env.WORKER_ID!;
const leaseMs = Number(process.env.LEASE_MS ?? 10_000);
const accepted = (process.env.E1_TYPES ?? "e1.effect,e1.hang,e1.block,e1.block-plain").split(",");

// Times come from the database server's clock (clock_timestamp()), one clock for all processes.
const record = (db: repo.Db, job: repo.ClaimedJob, kind: string, extra: { ckey?: string; startedAt?: string } = {}) => db.execute(sql`
  INSERT INTO e1_effects (job_id, worker, attempt, kind, ckey, started_at, finished_at)
  VALUES (${job.id}, ${workerId}, ${job.attempts}, ${kind}, ${extra.ckey ?? null}, coalesce(${extra.startedAt ?? null}::timestamptz, clock_timestamp()), clock_timestamp())`);
const dbNow = async (db: repo.Db) => (await db.execute<{ t: string }>(sql`SELECT clock_timestamp()::text AS t`)).rows[0]!.t;

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((res) => {
  const t = setTimeout(res, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
});

const handlers: Record<string, JobHandler> = {
  "e1.effect": async (db, job, ctx) => {
    const p = job.payload as { sleepMs: number; ckey?: string };
    const startedAt = await dbNow(db);
    await sleep(p.sleepMs, ctx.signal);
    await ctx.fenced((tx) => record(tx, job, "commit", { ckey: p.ckey, startedAt }));
    return { worker: workerId };
  },
  "e1.hang": async (db, job, ctx) => {
    await record(db, job, "attempt");
    if (job.attempts === 1) await sleep(600_000, ctx.signal); // heartbeats keep running; only a kill ends this
    await ctx.fenced((tx) => record(tx, job, "commit"));
    return { worker: workerId };
  },
  "e1.block": (db, job, ctx) => block(db, job, ctx, true),
  "e1.block-plain": (db, job, ctx) => block(db, job, ctx, false),
};

async function block(db: repo.Db, job: repo.ClaimedJob, ctx: Parameters<JobHandler>[2], fence: boolean) {
  const p = job.payload as { gate: string; release: string };
  await record(db, job, "attempt");
  const deadline = Date.now() + 90_000;
  if (job.attempts === 1) {
    // Event loop blocked: no heartbeat timer can run, so the lease lapses while this "stalls".
    while (!existsSync(p.gate) && Date.now() < deadline) { /* spin */ }
  } else {
    while (!existsSync(p.release) && Date.now() < deadline && !ctx.signal.aborted) await new Promise((r) => setTimeout(r, 50));
  }
  if (fence) await ctx.fenced((tx) => record(tx, job, "commit"));
  return { worker: workerId, attempt: job.attempts };
}

for (const type of accepted) {
  JOB_HANDLERS[type] = handlers[type]!;
  JOB_TYPES.push(type);
}

const h = await repo.openDatabase(process.env.DATABASE_URL);
const ac = new AbortController();
process.on("SIGTERM", () => ac.abort());
process.stdout.write(`READY ${workerId} ${process.pid}\n`);
await runWorker({ db: h.db, workerId, signal: ac.signal, leaseMs, pollMs: Number(process.env.POLL_MS ?? 50), tickEveryMs: 3_600_000 });
await h.close();
