import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { getDb } from "@/lib/db";
import { getSession } from "@/lib/auth";
import { isHealthProbe } from "@/lib/health";

export const dynamic = "force-dynamic";

/**
 * Liveness/readiness. Anyone gets `{ ok }` and the status code (enough for load balancers, Docker and
 * uptime checks). The details (database driver and latency, queue and worker counts, error text) go
 * only to the recovery supervisor (it sends a token derived from SITESENSE_SECRET_KEY) and to signed-in
 * users. A header-based "loopback" check was not used: without a reverse proxy a client can forge it.
 */
export async function GET(req: Request) {
  const checks: Record<string, unknown> = {};
  let ok = true;
  try {
    const h = await getDb();
    const t0 = Date.now();
    await repo.ping(h.db);
    checks.database = { ok: true, ms: Date.now() - t0, driver: h.driver };
    const q = await repo.queueStats(h.db);
    checks.queue = { ok: true, expiredLeases: q.expiredLeases, dead: q.byStatus.dead ?? 0 };
    const workers = await repo.listWorkers(h.db, 100);
    // Informational: the web process stays healthy without workers; jobs wait in the queue.
    checks.workers = { running: workers.filter((w) => w.state === "running").length, lost: workers.filter((w) => w.state === "lost").length };
  } catch (e) {
    ok = false;
    checks.database = { ok: false, error: (e as Error).message.slice(0, 200) };
  }
  const g = globalThis as unknown as { __sitesenseWorkerBeat?: number };
  if (process.env.SITESENSE_EMBEDDED_WORKER === "1") {
    const age = g.__sitesenseWorkerBeat ? Date.now() - g.__sitesenseWorkerBeat : null;
    const workerOk = age !== null && age < 120_000;
    checks.worker = { ok: workerOk, lastBeatAgoMs: age };
    ok &&= workerOk;
  }
  const detailed = isHealthProbe(req.headers) || !!(await getSession().catch(() => null));
  return NextResponse.json(detailed ? { ok, checks } : { ok }, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });
}
