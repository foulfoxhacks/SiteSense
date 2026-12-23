import "server-only";
import { migrate, openDatabase, type DbHandle } from "@sitesense/database";
import { hostname } from "node:os";
import { ensurePluginsLoaded } from "@sitesense/plugins";
import { startPluginStatusReporting } from "@sitesense/autopilot";

const g = globalThis as unknown as { __sitesenseDb?: Promise<DbHandle> };

/** One database handle per server process (survives dev hot reloads). Migrates on first use. */
export function getDb(): Promise<DbHandle> {
  g.__sitesenseDb ??= (async () => {
    const h = await openDatabase();
    await migrate(h.db);
    await ensurePluginsLoaded();
    // This web process's plugin decisions and health, shown with the workers' on Health & recovery.
    const report = startPluginStatusReporting(h.db, `web-${hostname()}-${process.pid}`, "web", (e) => console.error(`plugin status report failed: ${e.message}`));
    await report.flush();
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
