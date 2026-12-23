/**
 * Worker loop: claims jobs from the durable queue with a lease, heartbeats while
 * running, and applies bounded retries. A crashed worker's lease expires and the
 * job is reclaimed by any other worker (or the same one after restart).
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { createLogger, type Logger } from "@sitesense/core";
import { executeAction, tick } from "./autopilot";

export interface WorkerOptions {
  db: Db;
  workerId: string;
  signal: AbortSignal;
  pollMs?: number;
  leaseMs?: number;
  tickEveryMs?: number;
  logger?: Logger;
  onHeartbeat?: () => void;
}

export async function runOnce(db: Db, workerId: string, leaseMs = 60_000, signal?: AbortSignal, log: Logger = createLogger({ workerId })) {
  const job = await repo.claimJob(db, workerId, leaseMs);
  if (!job) return null;
  const hb = setInterval(() => void repo.heartbeatJob(db, job.id, workerId, leaseMs).catch(() => undefined), Math.max(1000, leaseMs / 3));
  try {
    let result: unknown;
    if (job.type === "action.execute") {
      const { actionId } = job.payload as { actionId: string };
      result = await executeAction(db, job.workspaceId, actionId, job, { signal, heartbeat: () => repo.heartbeatJob(db, job.id, workerId, leaseMs) });
    } else {
      throw new Error(`Unknown job type ${job.type}`);
    }
    await repo.completeJob(db, job.id, result ?? null);
    log.info("job.succeeded", { jobId: job.id, type: job.type });
    return { job, ok: true as const };
  } catch (e) {
    const outcome = await repo.failJob(db, job.id, (e as Error).message);
    log.warn("job.failed", { jobId: job.id, type: job.type, attempt: job.attempts, outcome, error: (e as Error).message });
    return { job, ok: false as const, error: (e as Error).message };
  } finally {
    clearInterval(hb);
  }
}

export async function runWorker(o: WorkerOptions) {
  const log = o.logger ?? createLogger({ component: "worker", workerId: o.workerId });
  let lastTick = 0;
  log.info("worker.start");
  while (!o.signal.aborted) {
    o.onHeartbeat?.();
    try {
      if (Date.now() - lastTick > (o.tickEveryMs ?? 60_000)) {
        lastTick = Date.now();
        const proposed = await tick(o.db);
        if (proposed.length) log.info("autopilot.tick", { proposed: proposed.length });
      }
      const r = await runOnce(o.db, o.workerId, o.leaseMs, o.signal, log);
      if (!r) await new Promise((res) => setTimeout(res, o.pollMs ?? 1000));
    } catch (e) {
      log.error("worker.loop-error", { error: (e as Error).message });
      await new Promise((res) => setTimeout(res, 5000));
    }
  }
  log.info("worker.stop");
}
