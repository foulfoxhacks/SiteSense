/**
 * Logical backup/restore that works identically for PGlite and PostgreSQL.
 * Format: gzip'd JSON lines. Line 1 is a header (format version, applied
 * migrations, timestamp); then {"table": ..., "row": {...}} per row, in
 * foreign-key order. Restore requires the same migration set and an empty
 * database (or --force, which truncates first).
 */
import { createReadStream, createWriteStream } from "node:fs";
import { createGunzip, createGzip } from "node:zlib";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { sql } from "drizzle-orm";
import type { Db } from "./client";

export const BACKUP_TABLES = [
  "organizations", "users", "auth_accounts", "auth_two_factors", "auth_passkeys", "workspaces", "memberships", "api_keys", "projects", "websites", "integrations",
  "policy_rules", "resource_budgets", "crawls", "crawl_pages", "crawl_links", "findings", "duplicate_clusters", "page_stats",
  "actions", "action_events", "jobs", "health_checks", "incidents", "audit_events", "notifications",
  "webhooks", "webhook_deliveries", "email_deliveries", "competitors", "competitor_crawls", "competitor_pages", "backlinks", "gsc_syncs", "gsc_rows",
  "conversion_sites", "conversion_goals", "conversion_funnels", "experiments", "conversion_events", "experiment_exposures", "ai_calls", "content_drafts", "github_repo_snapshots", "chat_deliveries", "social_posts", "social_post_approvals", "site_connections", "remediations", "remediation_approvals",
] as const;

/**
 * Tables deliberately left out of backups: runtime state that is rebuilt when processes start.
 * auth_sessions and auth_verifications are short-lived sign-in state: after a restore everyone signs in again.
 */
export const BACKUP_EXCLUDED = ["auth_sessions", "auth_verifications", "workers", "leases", "integration_health", "rate_limits", "job_claims", "oauth_states", "plugin_status", "plugin_enable_requests", "previews"] as const;

const FORMAT = "sitesense-backup/1";

async function appliedMigrations(db: Db): Promise<string[]> {
  return (await db.execute<{ name: string }>(sql`SELECT name FROM _sitesense_migrations ORDER BY name`)).rows.map((r) => r.name);
}

export async function backupDatabase(db: Db, file: string): Promise<{ rows: number; tables: number }> {
  const gz = createGzip();
  const outStream = gz.pipe(createWriteStream(file));
  const write = async (obj: unknown) => {
    if (!gz.write(JSON.stringify(obj) + "\n")) await once(gz, "drain");
  };
  await write({ format: FORMAT, createdAt: new Date().toISOString(), migrations: await appliedMigrations(db) });
  let rows = 0;
  for (const table of BACKUP_TABLES) {
    // Page through large tables to bound memory.
    for (let offset = 0; ; offset += 1000) {
      const res = await db.execute<{ r: unknown }>(sql`SELECT to_jsonb(x) AS r FROM ${sql.identifier(table)} x ORDER BY x.ctid LIMIT 1000 OFFSET ${offset}`);
      for (const { r } of res.rows) await write({ table, row: r });
      rows += res.rows.length;
      if (res.rows.length < 1000) break;
    }
  }
  gz.end();
  await once(outStream, "finish");
  return { rows, tables: BACKUP_TABLES.length };
}

export async function restoreDatabase(db: Db, file: string, force = false): Promise<{ rows: number }> {
  let header: { format: string; migrations: string[] } | null = null;
  let rows = 0;
  await db.transaction(async (tx) => {
    // Open the file only now: readline emits lines as soon as it is created, and lines emitted
    // before iteration starts are dropped. Awaiting BEGIN in between lost data or hung.
    const source = createReadStream(file);
    const input = source.pipe(createGunzip());
    source.on("error", (e) => input.destroy(e));
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        if (!header) {
          header = obj;
          if (header!.format !== FORMAT) throw new Error(`Unsupported backup format ${header!.format}`);
          const current = await appliedMigrations(tx as unknown as Db);
          if (JSON.stringify(current) !== JSON.stringify(header!.migrations)) {
            throw new Error(`Schema mismatch: backup has migrations [${header!.migrations.join(", ")}], database has [${current.join(", ")}]`);
          }
          const [{ n } = { n: 0 }] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM users`)).rows;
          if (n > 0 && !force) throw new Error("Target database is not empty; pass --force to replace its contents");
          if (force) await tx.execute(sql.raw(`TRUNCATE ${BACKUP_TABLES.map((t) => `"${t}"`).join(", ")} CASCADE`));
          continue;
        }
        if (!(BACKUP_TABLES as readonly string[]).includes(obj.table)) throw new Error(`Unknown table ${obj.table} in backup`);
        await tx.execute(sql`INSERT INTO ${sql.identifier(obj.table)} SELECT * FROM jsonb_populate_record(NULL::${sql.identifier(obj.table)}, ${JSON.stringify(obj.row)}::jsonb)`);
        rows++;
      }
    } finally {
      lines.close();
      input.destroy();
    }
    if (!header) throw new Error("Empty or invalid backup file");
  });
  return { rows };
}
