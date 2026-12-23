/**
 * Database connection. Two drivers share one schema and one code path:
 *  - DATABASE_URL=postgres://...   node-postgres pool (Standard/Expanded profiles, multi-process)
 *  - DATABASE_URL=pglite:///path   embedded PGlite (Minimal profile, single process)
 *  - DATABASE_URL=memory://        in-memory PGlite (tests)
 * PGlite is single-process: a lock file prevents a second process from opening
 * the same data directory and corrupting it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { createLogger } from "@sitesense/core";
import * as schema from "./schema";

const poolLog = createLogger({ component: "database" });

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
  db: Db;
  driver: "postgres" | "pglite";
  url: string;
  close: () => Promise<void>;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class DatabaseLockedError extends Error {}

function acquireLock(dir: string): () => void {
  const lock = `${dir}.lock`;
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    if (pid && pid !== process.pid && pidAlive(pid)) {
      throw new DatabaseLockedError(`Embedded database ${dir} is in use by process ${pid}. PGlite supports one process at a time: stop that process, run this through the API, or use DATABASE_URL=postgres://... for multi-process deployments.`);
    }
  }
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, String(process.pid));
  return () => {
    try {
      if (readFileSync(lock, "utf8") === String(process.pid)) rmSync(lock);
    } catch { /* already gone */ }
  };
}

export function defaultDatabaseUrl(): string {
  return process.env.DATABASE_URL ?? `pglite://${resolve(process.env.SITESENSE_DATA_DIR ?? ".sitesense-data", "db")}`;
}

export async function openDatabase(url = defaultDatabaseUrl()): Promise<DbHandle> {
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    const pg = await import("pg");
    const pool = new pg.default.Pool({ connectionString: url, max: Number(process.env.SITESENSE_DB_POOL ?? 10) });
    // An idle pooled connection can be closed by the server (restart, failover, pg_terminate_backend).
    // node-postgres reports that as an "error" event on the pool; without a listener it crashes the
    // process. The pool discards that connection and opens a new one for the next query.
    pool.on("error", (e: Error & { code?: string }) => poolLog.warn("db.pool.connection-lost", { error: e.message, code: e.code }));
    return { db: drizzlePg(pool, { schema }), driver: "postgres", url, close: () => pool.end() };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  if (url === "memory://") {
    const client = new PGlite();
    return { db: drizzlePglite(client, { schema }) as unknown as Db, driver: "pglite", url, close: () => client.close() };
  }
  if (!url.startsWith("pglite://")) throw new Error(`Unsupported DATABASE_URL scheme: ${url.split(":")[0]}`);
  const dir = url.slice("pglite://".length);
  mkdirSync(dir, { recursive: true });
  const release = acquireLock(dir);
  const client = new PGlite(dir);
  const onExit = () => release();
  process.once("exit", onExit);
  return {
    db: drizzlePglite(client, { schema }) as unknown as Db,
    driver: "pglite",
    url,
    close: async () => {
      await client.close();
      release();
      process.off("exit", onExit);
    },
  };
}
