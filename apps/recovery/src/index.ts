/**
 * Entry point for `sitesense start`: supervises the web app (and the worker when
 * DATABASE_URL is PostgreSQL; with the embedded database the web process runs
 * the worker in-process because PGlite is single-process).
 */
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { Supervisor, type ManagedProcess } from "./supervisor";

const root = resolve(import.meta.dirname, "../../..");
const dataDir = resolve(process.env.SITESENSE_DATA_DIR ?? resolve(root, ".sitesense-data"));
const port = process.env.PORT ?? "3000";
const usingPostgres = (process.env.DATABASE_URL ?? "").startsWith("postgres");
const webMode = process.env.SITESENSE_WEB_MODE === "dev" || !existsSync(resolve(root, "apps/web/.next/BUILD_ID")) ? "dev" : "start";
const nextBin = resolve(root, "apps/web/node_modules/next/dist/bin/next");

const processes: ManagedProcess[] = [{
  name: "web",
  command: process.execPath,
  args: [nextBin, webMode, "-p", port],
  cwd: resolve(root, "apps/web"),
  env: { SITESENSE_DATA_DIR: dataDir, SITESENSE_EMBEDDED_WORKER: usingPostgres ? "0" : "1" },
  healthUrl: `http://127.0.0.1:${port}/api/health`,
}];
if (usingPostgres) {
  processes.push({ name: "worker", command: process.execPath, args: ["--import", "tsx", resolve(root, "apps/worker/src/index.ts")], cwd: root, env: { SITESENSE_DATA_DIR: dataDir } });
}

const sup = new Supervisor({ processes, stateDir: resolve(dataDir, "recovery"), startupGraceMs: webMode === "dev" ? 120_000 : 30_000 });
sup.start();
process.stderr.write(`SiteSense starting: web on http://localhost:${port} (${webMode}), ${usingPostgres ? "separate worker" : "embedded worker"}, recovery state in ${resolve(dataDir, "recovery")}\n`);
const shutdown = async () => {
  await sup.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
