import { runWorker } from "@sitesense/autopilot";
import { getDb } from "./lib/db";

const g = globalThis as unknown as { __sitesenseWorker?: AbortController; __sitesenseWorkerBeat?: number };
if (!g.__sitesenseWorker) {
  g.__sitesenseWorker = new AbortController();
  const h = await getDb();
  void runWorker({ db: h.db, workerId: `web-${process.pid}`, signal: g.__sitesenseWorker.signal, onHeartbeat: () => { g.__sitesenseWorkerBeat = Date.now(); } });
}
