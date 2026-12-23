/** Plugin load decisions and health, as reported by each SiteSense process (instance-wide, not per workspace). */
import { desc, eq, gt, lt, max, sql } from "drizzle-orm";
import type { Db } from "./client";
import * as t from "./schema";

export type PluginStatusRow = typeof t.pluginStatus.$inferSelect;
/** `key` identifies the plugin within the process (its folder name). */
export type PluginStatusInput = Omit<typeof t.pluginStatus.$inferInsert, "id" | "updatedAt" | "processId"> & { key: string };

/** Replaces this process's rows with the given ones (one per plugin), and prunes reports older than a week. */
export async function reportPluginStatus(db: Db, processId: string, rows: PluginStatusInput[]) {
  await db.transaction(async (tx) => {
    await tx.delete(t.pluginStatus).where(eq(t.pluginStatus.processId, processId));
    if (rows.length) await tx.insert(t.pluginStatus).values(rows.map(({ key, ...r }) => ({ ...r, processId, id: `${processId}|${key}`, updatedAt: new Date() })));
    await tx.delete(t.pluginStatus).where(lt(t.pluginStatus.updatedAt, new Date(Date.now() - 7 * 86_400_000)));
  });
}

/** Removes a process's reports (it stopped). */
export async function clearPluginStatus(db: Db, processId: string) {
  await db.delete(t.pluginStatus).where(eq(t.pluginStatus.processId, processId));
}

export async function listPluginStatus(db: Db, limit = 500): Promise<PluginStatusRow[]> {
  return db.select().from(t.pluginStatus).orderBy(t.pluginStatus.name, desc(t.pluginStatus.updatedAt)).limit(limit);
}

/**
 * Asks every process to re-enable `name` if it disabled it (they poll; see startPluginStatusReporting).
 * Returns the request time (database clock), which processes compare with the last request they saw.
 */
export async function requestPluginEnable(db: Db, name: string, requestedBy: string): Promise<Date> {
  // Millisecond precision on the database clock: JavaScript dates have milliseconds, so a microsecond
  // value read back and compared with `>` would match its own request again.
  const now = sql`date_trunc('milliseconds', now())`;
  const [r] = await db.insert(t.pluginEnableRequests).values({ name, requestedBy, requestedAt: now })
    .onConflictDoUpdate({ target: t.pluginEnableRequests.name, set: { requestedAt: now, requestedBy } })
    .returning({ at: t.pluginEnableRequests.requestedAt });
  return r!.at;
}

/** Requests newer than `since` (all when null), oldest first. */
export async function pluginEnableRequestsSince(db: Db, since: Date | null) {
  const q = db.select().from(t.pluginEnableRequests);
  return (since ? q.where(gt(t.pluginEnableRequests.requestedAt, since)) : q).orderBy(t.pluginEnableRequests.requestedAt);
}

/** The newest request time, so a process starting now ignores requests made before it started. */
export async function latestPluginEnableRequest(db: Db): Promise<Date | null> {
  const [r] = await db.select({ at: max(t.pluginEnableRequests.requestedAt) }).from(t.pluginEnableRequests);
  return r?.at ?? null;
}
