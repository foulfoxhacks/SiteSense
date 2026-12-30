/**
 * Worker loop (Execution Fabric). Claims jobs from the durable queue under a lease, heartbeats
 * while running, and applies bounded retries. Every outcome is fenced on the lease: if the lease
 * was lost (this worker stalled and another reclaimed the job), the result is discarded.
 * A running job is aborted when its lease is lost, a cancel is requested, or the worker stops.
 * Exactly one worker at a time runs the AutoPilot scheduler, guarded by a named lease.
 */
import { publishPost } from "./publish";
import { hostname } from "node:os";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { createLogger, type Logger } from "@sitesense/core";
import { executeAction, settleAbandonedAction, tick } from "./autopilot";
import { deliverWebhook } from "./webhooks";
import { deliverEmail } from "./email";
import { deliverChat } from "./chat";
import { applyRemediationJob, rollbackRemediationJob, settleAbandonedRemediation } from "./remediation";
import { previewRemediationJob, REMEDIATION_PREVIEW_JOB, startPreviewKeeper } from "./twin";
import { ensurePluginsLoaded } from "@sitesense/plugins";
import { startPluginStatusReporting } from "./plugin-status";

export interface JobContext {
  signal: AbortSignal;
  /** The worker running the job. */
  workerId?: string;
  heartbeat: () => Promise<void>;
  /**
   * Runs `fn` in a transaction only while this worker still holds the job's lease (repo.withJobLease).
   * Use it for database side effects that must not be committed by a worker whose lease lapsed:
   * when the lease is gone nothing is written and the job ends as "lease-lost" without a retry
   * being recorded by this worker.
   */
  fenced: <T>(fn: (tx: Db) => Promise<T>) => Promise<T>;
}
export type JobHandler = (db: Db, job: repo.ClaimedJob, ctx: JobContext) => Promise<unknown>;

/** Every job type a worker executes. A worker claims only these types. */
export const JOB_HANDLERS: Record<string, JobHandler> = {
  "action.execute": (db, job, ctx) => executeAction(db, job.workspaceId, (job.payload as { actionId: string }).actionId, job, ctx),
  [repo.WEBHOOK_JOB]: (db, job, ctx) => {
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set; cannot sign webhook deliveries");
    return deliverWebhook(db, job, { secretKey, signal: ctx.signal });
  },
  [repo.EMAIL_JOB]: (db, job, ctx) => {
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set; cannot read SMTP passwords");
    return deliverEmail(db, job, { secretKey, signal: ctx.signal, publicUrl: process.env.SITESENSE_PUBLIC_URL || undefined });
  },
  [repo.PUBLISH_JOB]: (db, job) => {
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set; cannot read social credentials");
    return publishPost(db, job, { secretKey });
  },
  [repo.CHAT_JOB]: (db, job, ctx) => {
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set; cannot read chat credentials");
    return deliverChat(db, job, { secretKey, signal: ctx.signal, publicUrl: process.env.SITESENSE_PUBLIC_URL || undefined });
  },
  [repo.REMEDIATION_APPLY_JOB]: (db, job, ctx) => {
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set; cannot read site credentials");
    return applyRemediationJob(db, job, { secretKey, signal: ctx.signal, fenced: ctx.fenced });
  },
  [REMEDIATION_PREVIEW_JOB]: (db, job, ctx) => previewRemediationJob(db, job, { signal: ctx.signal, workerId: ctx.workerId, fenced: ctx.fenced }),
  [repo.REMEDIATION_ROLLBACK_JOB]: (db, job) => {
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set; cannot read site credentials");
    return rollbackRemediationJob(db, job, { secretKey });
  },
};
export const JOB_TYPES = Object.keys(JOB_HANDLERS);
export const SCHEDULER_LEASE = "autopilot.scheduler";

export interface WorkerOptions {
  db: Db;
  workerId: string;
  signal: AbortSignal;
  pollMs?: number;
  leaseMs?: number;
  tickEveryMs?: number;
  logger?: Logger;
  onHeartbeat?: () => void;
  /** Register in the workers table (default true). */
  register?: boolean;
  version?: string;
}

class JobAborted extends Error {
  constructor(readonly reason: "cancelled" | "lease-lost" | "shutdown") {
    super(`Job aborted: ${reason}`);
  }
}

export type RunOnceResult =
  | { job: repo.ClaimedJob; ok: true; discarded?: boolean }
  | { job: repo.ClaimedJob; ok: false; error: string; outcome: "retry" | "dead" | "cancelled" | "lease-lost" };

/** Settles jobs whose lease expired on their final attempt, and the actions they carried. */
export async function reap(db: Db, log: Logger) {
  for (const j of await repo.reapExpiredJobs(db)) {
    log.warn("job.reaped", { jobId: j.id, type: j.type, status: j.status });
    if (j.type === repo.REMEDIATION_APPLY_JOB || j.type === repo.REMEDIATION_ROLLBACK_JOB) await settleAbandonedRemediation(db, j.workspaceId, (j.payload as { remediationId: string }).remediationId).catch((e) => log.error("job.reap-settle-failed", { jobId: j.id, error: (e as Error).message }));
    if (j.type === REMEDIATION_PREVIEW_JOB) {
      const p = j.payload as { previewId?: string; adopt?: { previewId: string } };
      const previewId = p.previewId ?? p.adopt?.previewId;
      if (previewId) await repo.failAbandonedPreview(db, j.workspaceId, previewId, "The worker building this preview stopped and the job ran out of attempts. Request the preview again.").catch((e) => log.error("job.reap-settle-failed", { jobId: j.id, error: (e as Error).message }));
    }
    if (j.type === "action.execute") await settleAbandonedAction(db, j.workspaceId, (j.payload as { actionId: string }).actionId, j.status).catch((e) => log.error("job.reap-settle-failed", { jobId: j.id, error: (e as Error).message }));
  }
}

export async function runOnce(db: Db, workerId: string, leaseMs = 60_000, signal?: AbortSignal, log: Logger = createLogger({ workerId })): Promise<RunOnceResult | null> {
  await reap(db, log);
  const job = await repo.claimJob(db, workerId, leaseMs, JOB_TYPES);
  if (!job) return null;
  const ac = new AbortController();
  const abort = (reason: JobAborted["reason"]) => { if (!ac.signal.aborted) ac.abort(new JobAborted(reason)); };
  const onStop = () => abort("shutdown");
  signal?.addEventListener("abort", onStop, { once: true });
  if (signal?.aborted) abort("shutdown");
  const beat = async () => {
    const r = await repo.heartbeatJob(db, job.id, workerId, leaseMs);
    if (!r.held) abort("lease-lost");
    else if (r.cancelRequested) abort("cancelled");
  };
  const hb = setInterval(() => void beat().catch(() => undefined), Math.max(250, leaseMs / 3));
  void repo.workerHeartbeat(db, workerId, job.id).catch(() => undefined);
  try {
    const handler = JOB_HANDLERS[job.type];
    if (!handler) throw new Error(`Unknown job type ${job.type}`);
    const fenced = async <T,>(fn: (tx: Db) => Promise<T>): Promise<T> => {
      try {
        return await repo.withJobLease(db, job.id, workerId, leaseMs, fn);
      } catch (e) {
        if (e instanceof repo.LeaseLostError) abort("lease-lost");
        throw e;
      }
    };
    const result = await handler(db, job, { signal: ac.signal, heartbeat: beat, fenced, workerId });
    if (ac.signal.aborted) throw ac.signal.reason;
    const held = await repo.completeJob(db, job.id, workerId, result ?? null);
    if (!held) log.warn("job.result-discarded", { jobId: job.id, reason: "lease lost before completion" });
    else log.info("job.succeeded", { jobId: job.id, type: job.type });
    void repo.recordWorkerOutcome(db, workerId, true).catch(() => undefined);
    return { job, ok: true, discarded: !held };
  } catch (e) {
    const reason = ac.signal.aborted ? (ac.signal.reason as JobAborted).reason : null;
    const message = (e as Error).message;
    void repo.recordWorkerOutcome(db, workerId, false).catch(() => undefined);
    if (reason === "cancelled") {
      await repo.markJobCancelled(db, job.id, workerId);
      if (job.type === "action.execute") await settleAbandonedAction(db, job.workspaceId, (job.payload as { actionId: string }).actionId, "cancelled");
      log.info("job.cancelled", { jobId: job.id });
      return { job, ok: false, error: message, outcome: "cancelled" };
    }
    if (reason === "lease-lost") {
      log.warn("job.lease-lost", { jobId: job.id });
      return { job, ok: false, error: message, outcome: "lease-lost" };
    }
    const retryAfterMs = (e as { retryAfterMs?: unknown }).retryAfterMs;
    const outcome = await repo.failJob(db, job.id, workerId, message, typeof retryAfterMs === "number" ? retryAfterMs : 0);
    log.warn("job.failed", { jobId: job.id, type: job.type, attempt: job.attempts, outcome: outcome ?? "lease-lost", error: message });
    return { job, ok: false, error: message, outcome: outcome ?? "lease-lost" };
  } finally {
    clearInterval(hb);
    signal?.removeEventListener("abort", onStop);
    void repo.workerHeartbeat(db, workerId, null).catch(() => undefined);
  }
}

export async function runWorker(o: WorkerOptions) {
  const log = o.logger ?? createLogger({ component: "worker", workerId: o.workerId });
  const tickEvery = o.tickEveryMs ?? 60_000;
  if (o.register !== false) await repo.registerWorker(o.db, { id: o.workerId, hostname: hostname(), pid: process.pid, jobTypes: JOB_TYPES, version: o.version ?? "0.1.0" });
  let lastTick = 0;
  // Plugins from SITESENSE_PLUGIN_DIR (once per process); failures are logged and never stop the worker.
  await ensurePluginsLoaded().catch((e) => log.error("plugins.load-failed", { error: (e as Error).message }));
  // Decisions and isolated-plugin health, visible in the app (Health & recovery) and GET /api/v1/plugins.
  const pluginReport = startPluginStatusReporting(o.db, o.workerId, "worker", (e) => log.warn("plugins.report-failed", { error: e.message }));
  await pluginReport.flush();
  log.info("worker.start");
  // Digital Twin previews held in the database: lease renewal, expiry, adoption of previews whose
  // worker died, and a sweep of copies no active preview names (at start, then every minute).
  const previews = startPreviewKeeper(o.db, o.workerId, { onError: (e) => log.warn("previews.keeper-failed", { error: e.message }) });
  while (!o.signal.aborted) {
    o.onHeartbeat?.();
    try {
      await repo.workerHeartbeat(o.db, o.workerId, null);
      if (Date.now() - lastTick > tickEvery) {
        lastTick = Date.now();
        // Only the lease holder schedules; the lease outlives one interval so a crashed holder is replaced.
        if (await repo.acquireLease(o.db, SCHEDULER_LEASE, o.workerId, tickEvery * 2)) {
          const proposed = await tick(o.db);
          if (proposed.length) log.info("autopilot.tick", { proposed: proposed.length });
        }
      }
      const r = await runOnce(o.db, o.workerId, o.leaseMs, o.signal, log);
      if (!r) await sleep(o.pollMs ?? 1000, o.signal);
    } catch (e) {
      log.error("worker.loop-error", { error: (e as Error).message });
      await sleep(5000, o.signal);
    }
  }
  await repo.releaseLease(o.db, SCHEDULER_LEASE, o.workerId).catch(() => undefined);
  await previews.stop();
  await pluginReport.stop(true);
  if (o.register !== false) await repo.stopWorker(o.db, o.workerId).catch(() => undefined);
  log.info("worker.stop");
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((res) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); }
    signal.addEventListener("abort", done, { once: true });
  });
}
