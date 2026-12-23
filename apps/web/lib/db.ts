import "server-only";
import { migrate, openDatabase, type DbHandle } from "@sitesense/database";

const g = globalThis as unknown as { __sitesenseDb?: Promise<DbHandle> };

/** One database handle per server process (survives dev hot reloads). Migrates on first use. */
export function getDb(): Promise<DbHandle> {
  g.__sitesenseDb ??= (async () => {
    const h = await openDatabase();
    await migrate(h.db);
    return h;
  })().catch((e) => {
    g.__sitesenseDb = undefined;
    throw e;
  });
  return g.__sitesenseDb;
}

export async function db() {
  return (await getDb()).db;
}
