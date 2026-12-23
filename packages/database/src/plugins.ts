/** Plugin load decisions and health, as reported by each SiteSense process (instance-wide, not per workspace). */
import { desc, eq, lt } from "drizzle-orm";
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
