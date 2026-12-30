/**
 * Entry point for `sitesense start`: supervises the web app (and the worker when
 * DATABASE_URL is PostgreSQL; with the embedded database the web process runs
 * the worker in-process because PGlite is single-process).
 */
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { createHmac } from "node:crypto";
import { Supervisor, type ManagedProcess } from "./supervisor";
import { startupGraceMs, webModeFor } from "./web-mode";

const root = resolve(import.meta.dirname, "../../..");
const dataDir = resolve(process.env.SITESENSE_DATA_DIR ?? resolve(root, ".sitesense-data"));
const port = process.env.PORT ?? "3000";
const usingPostgres = (process.env.DATABASE_URL ?? "").startsWith("postgres");
const decided = webModeFor(process.env.SITESENSE_WEB_MODE, existsSync(resolve(root, "apps/web/.next/BUILD_ID")));
if ("error" in decided) {
  process.stderr.write(`error: ${decided.error}\n`);
  process.exit(1);
}
const webMode = decided.mode;
const nextBin = resolve(root, "apps/web/node_modules/next/dist/bin/next");

const processes: ManagedProcess[] = [{
  name: "web",
  command: process.execPath,
  args: [nextBin, webMode, "-p", port],
  cwd: resolve(root, "apps/web"),
  env: { SITESENSE_DATA_DIR: dataDir, SITESENSE_EMBEDDED_WORKER: usingPostgres ? "0" : "1" },
  healthUrl: `http://127.0.0.1:${port}/api/health`,
  // Same derivation as apps/web/lib/health.ts: the web app then includes check details for incidents.
  healthHeaders: (process.env.SITESENSE_SECRET_KEY ?? "").length >= 32
    ? { "x-sitesense-health-token": createHmac("sha256", process.env.SITESENSE_SECRET_KEY!).update("sitesense-health-probe").digest("base64url") }
    : undefined,
}];
if (usingPostgres) {
  processes.push({ name: "worker", command: process.execPath, args: ["--import", "tsx", resolve(root, "apps/worker/src/index.ts")], cwd: root, env: { SITESENSE_DATA_DIR: dataDir } });
}

let exiting = false;
const sup: Supervisor = new Supervisor({
  processes, stateDir: resolve(dataDir, "recovery"), startupGraceMs: startupGraceMs(process.env.SITESENSE_STARTUP_GRACE_MS, webMode),
  // Too many restarts: stop everything and exit non-zero, so systemd (Restart=on-failure) or the
  // container runtime restarts SiteSense as a whole instead of this process waiting on its own.
  onCircuitOpen: (name) => {
    if (exiting) return;
    exiting = true;
    process.stderr.write(`SiteSense: ${name} kept failing; the recovery supervisor is stopping so the service manager can restart it.\n`);
    void sup.stop().finally(() => process.exit(1));
  },
});
sup.start();
process.stderr.write(`SiteSense starting: web on http://localhost:${port} (${webMode}), ${usingPostgres ? "separate worker" : "embedded worker"}, recovery state in ${resolve(dataDir, "recovery")}\n`);
const shutdown = async () => {
  if (exiting) return;
  exiting = true;
  await sup.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
