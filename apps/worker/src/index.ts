/** Standalone worker process (PostgreSQL deployments). Claims jobs from the durable queue until SIGTERM. */
import { hostname } from "node:os";
import { createServer } from "node:http";
import { migrate, openDatabase, pendingMigrations } from "@sitesense/database";
import { runWorker } from "@sitesense/autopilot";

// Liveness port: checked before anything else so a bad value (for example a systemd instance name
// that makes WORKER_HEALTH_PORT=94610) stops the start with a clear message instead of a crash loop.
const portText = process.env.WORKER_HEALTH_PORT ?? "0";
const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`WORKER_HEALTH_PORT must be a port number from 0 (off) to 65535, got "${portText}".\n`);
  process.exit(2);
}
const url = process.env.DATABASE_URL ?? "";
if (!url.startsWith("postgres") && process.env.SITESENSE_ALLOW_PGLITE_WORKER !== "1") {
  process.stderr.write("The standalone worker requires DATABASE_URL=postgres://... With the embedded database the web process runs the worker.\n");
  process.exit(2);
}
const h = await openDatabase();
if ((await pendingMigrations(h.db)).length) {
  if (process.env.SITESENSE_AUTO_MIGRATE === "1") await migrate(h.db);
  else {
    process.stderr.write("Pending migrations; run `sitesense init` first.\n");
    process.exit(2);
  }
}
const ac = new AbortController();
let lastBeat = Date.now();
// Liveness endpoint for the supervisor / container orchestrator.
if (port) createServer((_, res) => {
  const ok = Date.now() - lastBeat < 60_000;
  res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok, lastBeatAgoMs: Date.now() - lastBeat }));
}).listen(port);
process.on("SIGTERM", () => ac.abort());
process.on("SIGINT", () => ac.abort());
await runWorker({ db: h.db, workerId: `${hostname()}-${process.pid}`, signal: ac.signal, onHeartbeat: () => { lastBeat = Date.now(); } });
await h.close();
