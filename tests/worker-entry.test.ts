/**
 * The standalone worker entry point (apps/worker) as a child process: start-up refusals that must
 * stop the process with a clear message (exit 2) instead of crashing in a restart loop.
 * Regression: a systemd instance name like `sitesense-worker@10` made WORKER_HEALTH_PORT=94610, and
 * the worker crashed with RangeError after connecting to the database.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const tsx = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;

function runWorker(env: Record<string, string>) {
  const base: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const k of ["SYSTEMROOT", "ESBUILD_BINARY_PATH", "TEMP", "TMP"]) if (process.env[k]) base[k] = process.env[k]!;
  return spawnSync(process.execPath, ["--import", tsx, join(ROOT, "apps/worker/src/index.ts")], { env: { ...base, ...env }, cwd: ROOT, encoding: "utf8", timeout: 60_000 });
}

describe("apps/worker start-up checks", () => {
  it.each(["94610", "65536", "abc", "-1", "9461x"])("refuses WORKER_HEALTH_PORT=%s before touching the database", (port) => {
    const r = runWorker({ WORKER_HEALTH_PORT: port, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`WORKER_HEALTH_PORT must be a port number from 0 (off) to 65535, got "${port}"`);
  }, 60_000);

  it("refuses to run on the embedded database", () => {
    const r = runWorker({ WORKER_HEALTH_PORT: "9461", DATABASE_URL: "pglite:///nowhere" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("requires DATABASE_URL=postgres://");
  }, 60_000);
});
