import pg from "pg";
import { bootstrap, createProject, createWebsite, migrate, openDatabase, type DbHandle } from "@sitesense/database";

/**
 * SITESENSE_TEST_PG_URL=postgres://user@host:port/anydb runs the database-backed tests against a
 * real PostgreSQL server: every freshDb() gets its own database, dropped on close.
 * Without it, tests use in-memory PGlite.
 */
export const TEST_PG_URL = process.env.SITESENSE_TEST_PG_URL;

function withDatabase(url: string, name: string) {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: withDatabase(TEST_PG_URL!, "postgres") });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** A new, empty database (not migrated). */
export async function emptyDb(): Promise<DbHandle> {
  if (!TEST_PG_URL) return openDatabase("memory://");
  const name = `sitesense_t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await admin((c) => c.query(`CREATE DATABASE ${name}`));
  const h = await openDatabase(withDatabase(TEST_PG_URL, name));
  return {
    ...h,
    close: async () => {
      await h.close();
      await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}

export async function freshDb(): Promise<DbHandle> {
  const h = await emptyDb();
  await migrate(h.db);
  return h;
}

/** Opens a second, independent connection pool to the same PostgreSQL database (multi-worker tests). */
export async function secondConnection(h: DbHandle): Promise<DbHandle> {
  if (h.driver !== "postgres") throw new Error("secondConnection requires PostgreSQL");
  return openDatabase(h.url);
}

export async function seedWorkspace(h: DbHandle, email = `owner-${Math.random().toString(36).slice(2)}@example.test`) {
  const b = await bootstrap(h.db, { organization: "Org", workspace: "Main", email, name: "Owner", password: "correct horse battery" });
  const project = await createProject(h.db, b.workspace.id, "Site");
  return { ...b, project };
}

export { createWebsite };
