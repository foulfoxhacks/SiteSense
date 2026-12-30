/**
 * Phase E1 production verification of the database layer (cycle 27). Runs on PGlite and, with
 * SITESENSE_TEST_PG_URL, on a real PostgreSQL server (embedded-postgres 17 locally, PostgreSQL 16
 * and 17 in CI):
 *  - upgrades from every earlier schema version with data in it end with exactly the schema of a
 *    fresh install, keep the data, and backfill defaults the way bootstrap() sets them today;
 *  - a failing migration rolls back completely and is not recorded;
 *  - several connections migrating one empty database at once (web replicas and workers starting
 *    together) apply each migration exactly once (PostgreSQL only);
 *  - a backup restored into a new database is identical table by table (row count and a hash of
 *    every row), and a forced restore from a damaged file leaves the target untouched.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { hashPassword } from "@sitesense/core";
import { propose, runOnce } from "@sitesense/autopilot";
import { emptyDb, freshDb, seedWorkspace, TEST_PG_URL } from "./helpers";
import { startFixtureSite } from "./fixtures/site";

type Db = repo.Db;

async function schemaOf(db: Db) {
  const q = async (s: ReturnType<typeof sql>) => (await db.execute(s)).rows.map((r) => JSON.stringify(r));
  return {
    columns: await q(sql`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`),
    indexes: await q(sql`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`),
    constraints: await q(sql`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`),
  };
}

/** When each budget kind and default policy rule first appeared in bootstrap(), by migration. */
const BUDGET_INTRODUCED: Record<string, string> = {
  crawl_pages: "0000", ai_tokens: "0000", api_calls: "0000", publish_posts: "0000", experiments: "0000",
  render_pages: "0010", ai_cost_cents: "0012", remediations: "0016",
};
const RULE_INTRODUCED: Record<string, string> = { "crawl.*": "0000", "audit.*": "0000", "gsc.sync": "0009", "github.collect": "0014" };

/**
 * Inserts what bootstrap() of that era would have written, plus a website, crawl, job and audit
 * row, using only columns that exist since 0000. Returns the ids.
 */
async function seedAtVersion(db: Db, version: string) {
  const one = async <T,>(s: ReturnType<typeof sql>) => (await db.execute(s)).rows[0] as T;
  const org = await one<{ id: string }>(sql`INSERT INTO organizations (name) VALUES ('Old org') RETURNING id`);
  // Since 0019 (Better Auth) the password lives in auth_accounts (provider "credential"), as bootstrap() writes it.
  const user = version < "0019"
    ? await one<{ id: string }>(sql`INSERT INTO users (email, name, password_hash) VALUES (${`old-${version}@example.test`}, 'Old owner', ${hashPassword("old password 123")}) RETURNING id`)
    : await one<{ id: string }>(sql`INSERT INTO users (email, name) VALUES (${`old-${version}@example.test`}, 'Old owner') RETURNING id`);
  if (version >= "0019") await db.execute(sql`INSERT INTO auth_accounts (user_id, provider_id, account_id, password) VALUES (${user.id}, 'credential', ${user.id}, ${hashPassword("old password 123")})`);
  const ws = await one<{ id: string }>(sql`INSERT INTO workspaces (organization_id, name, slug) VALUES (${org.id}, 'Old', ${`old-${version}`}) RETURNING id`);
  await db.execute(sql`INSERT INTO memberships (workspace_id, user_id, role) VALUES (${ws.id}, ${user.id}, 'owner')`);
  for (const b of repo.DEFAULT_BUDGETS) {
    if (BUDGET_INTRODUCED[b.kind]! <= version) await db.execute(sql`INSERT INTO resource_budgets (workspace_id, kind, "limit") VALUES (${ws.id}, ${b.kind}, ${b.limit})`);
  }
  for (const [rule, since] of Object.entries(RULE_INTRODUCED)) {
    if (since <= version) await db.execute(sql`INSERT INTO policy_rules (workspace_id, action_type, effect, max_risk) VALUES (${ws.id}, ${rule}, 'allow', 'low')`);
  }
  const project = await one<{ id: string }>(sql`INSERT INTO projects (workspace_id, name) VALUES (${ws.id}, 'Old site') RETURNING id`);
  const site = await one<{ id: string }>(sql`INSERT INTO websites (workspace_id, project_id, url, crawl_max_pages) VALUES (${ws.id}, ${project.id}, 'https://old.example/', 42) RETURNING id`);
  const crawl = await one<{ id: string }>(sql`INSERT INTO crawls (workspace_id, website_id, status, start_url, pages_crawled) VALUES (${ws.id}, ${site.id}, 'succeeded', 'https://old.example/', 7) RETURNING id`);
  const job = await one<{ id: string }>(sql`INSERT INTO jobs (workspace_id, type, payload, status, attempts) VALUES (${ws.id}, 'action.execute', '{"actionId":"x"}'::jsonb, 'succeeded', 1) RETURNING id`);
  await db.execute(sql`INSERT INTO integrations (workspace_id, provider, status) VALUES (${ws.id}, 'webhook', 'connected')`);
  await db.execute(sql`INSERT INTO audit_events (workspace_id, actor_kind, actor_id, action, target) VALUES (${ws.id}, 'system', 'old', 'workspace.create', ${ws.id})`);
  return { ws: ws.id, user: user.id, site: site.id, crawl: crawl.id, job: job.id, project: project.id };
}

const kindsOf = async (db: Db, ws: string) => (await repo.budgetsFor(db, ws)).map((b) => `${b.kind}=${b.limit}`).sort();
const rulesOf = async (db: Db, ws: string) => (await repo.policyRulesFor(db, ws)).map((r) => `${r.scope.actionType}:${r.effect}:${r.maxRisk}`).sort();

let reference: Awaited<ReturnType<typeof schemaOf>>;
beforeAll(async () => {
  const h = await freshDb();
  reference = await schemaOf(h.db);
  await h.close();
});

describe("migrations from every earlier version", () => {
  const versions = repo.MIGRATIONS.map((m) => m.name.slice(0, 4)).slice(0, -1);

  it("lists every migration file in order, with unique names", () => {
    const names = repo.MIGRATIONS.map((m) => m.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((n, i) => n.startsWith(String(i).padStart(4, "0") + "_"))).toBe(true);
  });

  it.each(versions)("from %s with data: same schema as a fresh install, data kept, defaults backfilled", async (version) => {
    const h = await emptyDb();
    try {
      const upTo = repo.MIGRATIONS.filter((m) => m.name.slice(0, 4) <= version);
      expect(await repo.migrate(h.db, upTo)).toEqual(upTo.map((m) => m.name));
      const seed = await seedAtVersion(h.db, version);

      const rest = await repo.migrate(h.db);
      expect(rest).toEqual(repo.MIGRATIONS.slice(upTo.length).map((m) => m.name));
      expect(await repo.pendingMigrations(h.db)).toEqual([]);
      expect(await schemaOf(h.db)).toEqual(reference);

      // The old rows survive and the application reads them with today's code.
      expect(await repo.authenticate(h.db, `old-${version}@example.test`, "old password 123")).not.toBeNull();
      const sites = await repo.listWebsites(h.db, seed.ws);
      expect(sites.map((s) => [s.id, s.url, s.crawlMaxPages])).toEqual([[seed.site, "https://old.example/", 42]]);
      expect(sites[0]!.renderJs).toBe(false);
      expect((await repo.getCrawl(h.db, seed.ws, seed.crawl))?.pagesCrawled).toBe(7);
      expect((await repo.getJob(h.db, seed.ws, seed.job))?.cancelRequested).toBe(false);

      // An upgraded workspace has the budgets and default rules a workspace created today gets.
      const today = await repo.bootstrap(h.db, { organization: "New", workspace: "New", email: `new-${version}@example.test`, name: "New", password: "new password 123" });
      expect(await kindsOf(h.db, seed.ws)).toEqual(await kindsOf(h.db, today.workspace.id));
      expect(await rulesOf(h.db, seed.ws)).toEqual(await rulesOf(h.db, today.workspace.id));
      // And the app can write through the upgraded schema (columns added later have defaults).
      await repo.createWebsite(h.db, seed.ws, { projectId: seed.project, url: "https://old.example/new" });
      await repo.enqueueJob(h.db, seed.ws, "action.execute", { actionId: "y" }, { idempotencyKey: "k", concurrencyKey: "c" });
    } finally {
      await h.close();
    }
  }, 120_000);
});

describe("migration transactions", () => {
  it("a failing migration is rolled back completely and not recorded; earlier ones stay", async () => {
    const h = await emptyDb();
    try {
      const bad: repo.Migration = { name: "9999_bad.sql", sql: "CREATE TABLE zz_half_done (x int);\n--> statement-breakpoint\nINSERT INTO zz_half_done VALUES (1);\n--> statement-breakpoint\nSELECT 1 / 0;" };
      await expect(repo.migrate(h.db, [...repo.MIGRATIONS, bad])).rejects.toThrow(/^Migration 9999_bad\.sql failed and was rolled back: division by zero$/);
      const exists = await h.db.execute<{ t: string | null }>(sql`SELECT to_regclass('public.zz_half_done')::text AS t`);
      expect(exists.rows[0]!.t).toBeNull();
      expect(await repo.pendingMigrations(h.db, [...repo.MIGRATIONS, bad])).toEqual(["9999_bad.sql"]);
      expect(await repo.pendingMigrations(h.db)).toEqual([]);
      expect(await schemaOf(h.db)).toEqual(reference);
    } finally {
      await h.close();
    }
  }, 60_000);

  it.skipIf(!TEST_PG_URL)("connections migrating one empty database at once apply each migration exactly once", async () => {
    const h = await emptyDb();
    const others = await Promise.all([1, 2, 3, 4, 5].map(() => repo.openDatabase(h.url)));
    try {
      const results = await Promise.allSettled([h, ...others].map((x) => repo.migrate(x.db)));
      const errors = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason));
      expect(errors).toEqual([]);
      const applied = results.flatMap((r) => (r as PromiseFulfilledResult<string[]>).value);
      expect(applied.sort()).toEqual(repo.MIGRATIONS.map((m) => m.name));
      const ledger = await h.db.execute<{ name: string; n: number }>(sql`SELECT name, count(*)::int AS n FROM _sitesense_migrations GROUP BY name ORDER BY name`);
      expect(ledger.rows.map((r) => [r.name, r.n])).toEqual(repo.MIGRATIONS.map((m) => [m.name, 1]));
      expect(await schemaOf(h.db)).toEqual(reference);
    } finally {
      for (const o of others) await o.close();
      await h.close();
    }
  }, 120_000);
});

/** Row count and a hash over every row (to_jsonb text is canonical: keys sorted) for each backed-up table. */
async function fingerprint(db: Db) {
  const out: Record<string, string> = {};
  for (const table of repo.BACKUP_TABLES) {
    const r = await db.execute<{ n: number; h: string | null }>(sql`SELECT count(*)::int AS n, md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY to_jsonb(x)::text)) AS h FROM ${sql.identifier(table)} x`);
    out[table] = `${r.rows[0]!.n}:${r.rows[0]!.h ?? "-"}`;
  }
  return out;
}

describe("backup and restore integrity", () => {
  let site: Awaited<ReturnType<typeof startFixtureSite>>;
  let src: repo.DbHandle;
  let file: string;
  let seeded: Awaited<ReturnType<typeof seedWorkspace>>;
  let crawlId: string;
  const dir = mkdtempSync(join(tmpdir(), "ss-e1-backup-"));

  beforeAll(async () => {
    site = await startFixtureSite();
    src = await freshDb();
    seeded = await seedWorkspace(src);
    const ws = seeded.workspace.id;
    // Real data through the application: a crawl with audit and duplicate analysis via the queue.
    const w = await repo.createWebsite(src.db, ws, { projectId: seeded.project.id, url: site.origin + "/", allowPrivateNetwork: true, crawlDelayMs: 0 });
    const a = await propose(src.db, { workspaceId: ws, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: { kind: "user", id: seeded.user.id, role: "owner" } });
    while (await runOnce(src.db, "backup-worker", 60_000));
    crawlId = ((await repo.getAction(src.db, ws, a.id))!.result as { crawlId: string }).crawlId;
    await repo.createApiKey(src.db, ws, "k", ["project.read"], seeded.user.id);
    await repo.createWebhook(src.db, ws, { url: "https://hooks.example/x", events: ["*"] }, "backup-test-secret-key-0123456789abcdef");
    await repo.notify(src.db, ws, { kind: "test", severity: "info", title: "Unicode ✓ “quotes” and\nnewline" });
    await repo.setBudgetLimit(src.db, ws, "remediations", 3);
    file = join(dir, "b.jsonl.gz");
    await repo.backupDatabase(src.db, file);
  }, 120_000);
  afterAll(async () => { await src.close(); await site.close(); });

  it("restores every table identically (row counts and row hashes) into a new database", async () => {
    const before = await fingerprint(src.db);
    expect(Number(before.crawl_pages!.split(":")[0])).toBeGreaterThan(8);
    expect(Number(before.findings!.split(":")[0])).toBeGreaterThan(0);
    expect(Number(before.crawl_links!.split(":")[0])).toBeGreaterThan(0);
    const dst = await freshDb();
    try {
      await repo.restoreDatabase(dst.db, file);
      expect(await fingerprint(dst.db)).toEqual(before);
      // The restored copy works with the application, including encrypted secrets and password hashes.
      expect(await repo.authenticate(dst.db, seeded.user.email, "correct horse battery")).not.toBeNull();
      expect((await repo.listFindings(dst.db, seeded.workspace.id, crawlId)).length).toBe(Number(before.findings!.split(":")[0]));
      expect((await repo.budgetsFor(dst.db, seeded.workspace.id)).find((b) => b.kind === "remediations")?.limit).toBe(3);
      // A second backup of the restored database restores to the same state again (stable format).
      const again = join(dir, "again.jsonl.gz");
      await repo.backupDatabase(dst.db, again);
      const third = await freshDb();
      try {
        await repo.restoreDatabase(third.db, again);
        expect(await fingerprint(third.db)).toEqual(before);
      } finally {
        await third.close();
      }
    } finally {
      await dst.close();
    }
  }, 120_000);

  it("a forced restore from a damaged or truncated file changes nothing in the target", async () => {
    const target = await freshDb();
    try {
      const other = await seedWorkspace(target);
      await repo.createWebsite(target.db, other.workspace.id, { projectId: other.project.id, url: "https://keep.example/" });
      const before = await fingerprint(target.db);

      const lines = gunzipSync(readFileSync(file)).toString("utf8").split("\n");
      const damaged = join(dir, "damaged.jsonl.gz");
      const mid = Math.floor(lines.length * 0.8);
      writeFileSync(damaged, gzipSync([...lines.slice(0, mid), '{"table":"websites","row":{"id":"not-a-uuid"}}', ...lines.slice(mid)].join("\n")));
      await expect(repo.restoreDatabase(target.db, damaged, true)).rejects.toThrow();
      expect(await fingerprint(target.db)).toEqual(before);

      const truncated = join(dir, "truncated.jsonl.gz");
      const bytes = readFileSync(file);
      writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
      await expect(repo.restoreDatabase(target.db, truncated, true)).rejects.toThrow();
      expect(await fingerprint(target.db)).toEqual(before);

      const foreign = join(dir, "foreign.jsonl.gz");
      writeFileSync(foreign, gzipSync([lines[0], '{"table":"pg_authid","row":{}}'].join("\n")));
      await expect(repo.restoreDatabase(target.db, foreign, true)).rejects.toThrow(/Unknown table/);
      expect(await fingerprint(target.db)).toEqual(before);

      const header = JSON.parse(lines[0]!);
      const wrongSchema = join(dir, "wrong-schema.jsonl.gz");
      writeFileSync(wrongSchema, gzipSync([JSON.stringify({ ...header, migrations: header.migrations.slice(0, -1) }), ...lines.slice(1)].join("\n")));
      await expect(repo.restoreDatabase(target.db, wrongSchema, true)).rejects.toThrow(/Schema mismatch/);
      expect(await fingerprint(target.db)).toEqual(before);
    } finally {
      await target.close();
    }
  }, 120_000);
});
