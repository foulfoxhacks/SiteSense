/**
 * Applies SQL migrations (embedded from packages/database/migrations) in order, each in its own
 * transaction, recording them in _sitesense_migrations.
 *
 * Several processes may migrate at the same time (web replicas, a worker with
 * SITESENSE_AUTO_MIGRATE=1, `sitesense init`). Every step takes a transaction-scoped advisory lock
 * and re-checks whether the migration was applied in the meantime, so each migration runs exactly
 * once and the others wait instead of failing on "relation already exists".
 */
import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { MIGRATIONS } from "./migrations.generated";

export { MIGRATIONS };

/** Advisory lock id that serializes migrations across processes (exported for tests). */
export const MIGRATION_LOCK = 7_239_002;

export type Migration = { name: string; sql: string };

async function ensureLedger(db: Db) {
  // CREATE TABLE IF NOT EXISTS is not safe under concurrency in PostgreSQL (two sessions can both
  // pass the existence check and one fails on the catalog's unique index), so it runs under the lock.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await tx.execute(sql`CREATE TABLE IF NOT EXISTS _sitesense_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  });
}

/** Applies pending migrations; returns the names this call applied. `migrations` is for tests. */
export async function migrate(db: Db, migrations: readonly Migration[] = MIGRATIONS): Promise<string[]> {
  await ensureLedger(db);
  const applied: string[] = [];
  for (const { name: file, sql: text } of migrations) {
    const statements = text.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
    const ran = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
      const done = await tx.execute(sql`SELECT 1 FROM _sitesense_migrations WHERE name = ${file}`);
      if (done.rows.length) return false;
      for (const s of statements) await tx.execute(sql.raw(s));
      await tx.execute(sql`INSERT INTO _sitesense_migrations (name) VALUES (${file})`);
      return true;
    }).catch((e: Error & { cause?: Error }) => {
      // The driver error ("Failed query: ...") hides the reason; name the migration and the cause.
      throw new Error(`Migration ${file} failed and was rolled back: ${e.cause?.message ?? e.message}`, { cause: e });
    });
    if (ran) applied.push(file);
  }
  return applied;
}

export async function pendingMigrations(db: Db, migrations: readonly Migration[] = MIGRATIONS): Promise<string[]> {
  await ensureLedger(db);
  const done = new Set((await db.execute<{ name: string }>(sql`SELECT name FROM _sitesense_migrations`)).rows.map((r) => r.name));
  return migrations.map((x) => x.name).filter((n) => !done.has(n));
}
