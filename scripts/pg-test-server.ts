/**
 * Starts a real, local PostgreSQL 17 server for integration tests. Not used in production.
 * Binaries come from the `@embedded-postgres/<platform>` dev dependency, or from
 * SITESENSE_PG_BIN (a directory containing initdb and postgres; on Windows use a copy on a
 * short path when the checkout path exceeds MAX_PATH, see docs/install.md).
 *
 *   tsx scripts/pg-test-server.ts [--port 54329] [--dir <data dir>]
 *
 * Prints `READY postgres://...` once accepting connections; stops postgres on SIGINT/SIGTERM.
 * Authentication is `trust` on 127.0.0.1 only: this is a throwaway test cluster.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const port = Number(arg("port") ?? 54329);
const dir = arg("dir") ?? mkdtempSync(join(tmpdir(), "sitesense-pg-"));
const exe = process.platform === "win32" ? ".exe" : "";

function binDir(): string {
  if (process.env.SITESENSE_PG_BIN) return process.env.SITESENSE_PG_BIN;
  const req = createRequire(import.meta.url);
  const main = req.resolve("embedded-postgres");
  const platformPkg = `@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  const pkgMain = createRequire(main).resolve(platformPkg);
  return join(dirname(pkgMain), "..", "native", "bin");
}

async function waitReady(url: string, ms = 30_000) {
  const until = Date.now() + ms;
  for (;;) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.end();
      return;
    } catch (e) {
      await c.end().catch(() => {});
      if (Date.now() > until) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

const bin = binDir();
if (!existsSync(join(dir, "PG_VERSION"))) {
  const init = spawnSync(join(bin, `initdb${exe}`), ["-D", dir, "-U", "sitesense", "--auth=trust", "-E", "UTF8", "--locale=C"], { encoding: "utf8" });
  if (init.status !== 0) {
    process.stderr.write(`initdb failed (${init.error?.message ?? init.status}): ${init.stderr}\n`);
    process.exit(1);
  }
}
const server = spawn(join(bin, `postgres${exe}`), ["-D", dir, "-p", String(port), "-c", "listen_addresses=127.0.0.1", "-c", "max_connections=100"], { stdio: ["ignore", "ignore", "pipe"] });
server.stderr.on("data", (d: Buffer) => {
  const s = d.toString();
  if (/FATAL|PANIC|ERROR/.test(s)) process.stderr.write(`[postgres] ${s}`);
});
server.on("exit", (code) => {
  process.stderr.write(`postgres exited (${code})\n`);
  process.exit(code ?? 1);
});

const admin = `postgres://sitesense@127.0.0.1:${port}/postgres`;
const url = `postgres://sitesense@127.0.0.1:${port}/sitesense_test`;
try {
  await waitReady(admin);
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  const exists = await c.query("SELECT 1 FROM pg_database WHERE datname = 'sitesense_test'");
  if (!exists.rowCount) await c.query("CREATE DATABASE sitesense_test");
  await c.end();
  process.stdout.write(`READY ${url}\n`);
} catch (e) {
  process.stderr.write(`postgres did not become ready: ${(e as Error).message}\n`);
  server.kill();
  process.exit(1);
}

const stop = () => {
  // SIGINT = "fast shutdown" for postgres; on Windows kill() terminates the process.
  server.kill("SIGINT");
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
