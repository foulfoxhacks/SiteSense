/** Applies SQL migrations (embedded from packages/database/migrations) in order, each in its own transaction, recording them in _sitesense_migrations. */
import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { MIGRATIONS } from "./migrations.generated";


export async function migrate(db: Db): Promise<string[]> {
  await db.execute(sql`CREATE TABLE IF NOT EXISTS _sitesense_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.execute<{ name: string }>(sql`SELECT name FROM _sitesense_migrations`)).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const { name: file, sql: text } of MIGRATIONS) {
    if (done.has(file)) continue;
    const statements = text.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
    await db.transaction(async (tx) => {
      for (const s of statements) await tx.execute(sql.raw(s));
      await tx.execute(sql`INSERT INTO _sitesense_migrations (name) VALUES (${file})`);
    });
    applied.push(file);
  }
  return applied;
}

export async function pendingMigrations(db: Db): Promise<string[]> {
  await db.execute(sql`CREATE TABLE IF NOT EXISTS _sitesense_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.execute<{ name: string }>(sql`SELECT name FROM _sitesense_migrations`)).rows.map((r) => r.name));
  return MIGRATIONS.map((x) => x.name).filter((n) => !done.has(n));
}
