/** Developer growth (GitHub readings) and community notifications (Discord and Telegram deliveries). */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { eventMatches } from "@sitesense/core";
import type { Db } from "./client";
import * as t from "./schema";
import { enqueueJob } from "./repo";

export type GithubSnapshot = typeof t.githubRepoSnapshots.$inferSelect;

export async function insertGithubSnapshot(db: Db, row: Omit<typeof t.githubRepoSnapshots.$inferInsert, "id">) {
  const [r] = await db.insert(t.githubRepoSnapshots).values(row).returning();
  return r!;
}

/** Readings of one repository, newest first. */
export async function listGithubSnapshots(db: Db, workspaceId: string, repoName: string, limit = 90) {
  return db.select().from(t.githubRepoSnapshots).where(and(eq(t.githubRepoSnapshots.workspaceId, workspaceId), eq(t.githubRepoSnapshots.repo, repoName)))
    .orderBy(desc(t.githubRepoSnapshots.observedAt)).limit(limit);
}

/** Repositories with at least one reading, and when they were last read. */
export async function githubObservedRepos(db: Db, workspaceId: string) {
  return db.select({ repo: t.githubRepoSnapshots.repo, readings: sql<number>`count(*)::int`, last: sql<Date>`max(${t.githubRepoSnapshots.observedAt})` })
    .from(t.githubRepoSnapshots).where(eq(t.githubRepoSnapshots.workspaceId, workspaceId)).groupBy(t.githubRepoSnapshots.repo).orderBy(t.githubRepoSnapshots.repo);
}

// ---- Chat notifications ------------------------------------------------------------

export const CHAT_JOB = "chat.deliver";
export const CHAT_PROVIDERS = ["discord", "telegram"] as const;
/** Turn a chat connection off after this many failed deliveries in a row (each already retried). */
export const CHAT_DISABLE_AFTER = 20;
/** At most this many posts (attempts) per connection per period, across all workers. */
export const CHAT_RATE = { limit: 20, periodMs: 60_000 } as const;

/** Queues one post per active Discord or Telegram connection subscribed to the event (or only `onlyIntegrationId`). */
export async function queueChatDeliveries(db: Db, workspaceId: string, event: string, data: unknown, onlyIntegrationId?: string) {
  const conns = await db.select({ id: t.integrations.id, provider: t.integrations.provider, config: t.integrations.config }).from(t.integrations)
    .where(and(eq(t.integrations.workspaceId, workspaceId), inArray(t.integrations.provider, [...CHAT_PROVIDERS]), eq(t.integrations.status, "connected"),
      onlyIntegrationId ? eq(t.integrations.id, onlyIntegrationId) : undefined));
  const ids: string[] = [];
  for (const c of conns) {
    const events = Array.isArray(c.config.events) ? (c.config.events as string[]) : [];
    if (!onlyIntegrationId && !eventMatches(events, event)) continue;
    const [d] = await db.insert(t.chatDeliveries).values({ workspaceId, integrationId: c.id, provider: c.provider, event, payload: { event, workspaceId, occurredAt: new Date().toISOString(), data } }).returning({ id: t.chatDeliveries.id });
    await enqueueJob(db, workspaceId, CHAT_JOB, { deliveryId: d!.id }, { maxAttempts: 5, idempotencyKey: `chat-delivery:${d!.id}`, concurrencyKey: `chat:${c.id}`, concurrencyLimit: 1, rateKey: `chat:${c.id}`, rateLimit: CHAT_RATE.limit, ratePeriodMs: CHAT_RATE.periodMs });
    ids.push(d!.id);
  }
  return ids;
}

/** Delivery plus its connection, including the encrypted credential (worker use only). */
export async function chatDeliveryForSending(db: Db, workspaceId: string, deliveryId: string) {
  const [r] = await db.select({ d: t.chatDeliveries, c: t.integrations }).from(t.chatDeliveries)
    .innerJoin(t.integrations, eq(t.integrations.id, t.chatDeliveries.integrationId))
    .where(and(eq(t.chatDeliveries.workspaceId, workspaceId), eq(t.chatDeliveries.id, deliveryId)));
  return r ?? null;
}

/**
 * Records one attempt. A final failure counts against the connection; `refused` (the service rejected the
 * webhook or token) marks the connection as failing at once, so nothing more is sent until a check passes.
 */
export async function recordChatAttempt(db: Db, workspaceId: string, deliveryId: string, integrationId: string, r: { ok: boolean; final: boolean; httpStatus?: number | null; error?: string; durationMs: number; refused?: boolean }) {
  await db.update(t.chatDeliveries).set({
    attempts: sql`${t.chatDeliveries.attempts} + 1`,
    status: r.ok ? "succeeded" : r.final ? "failed" : "pending",
    httpStatus: r.httpStatus ?? null, error: r.error?.slice(0, 1000) ?? null, durationMs: r.durationMs,
    deliveredAt: r.ok ? new Date() : null,
  }).where(and(eq(t.chatDeliveries.workspaceId, workspaceId), eq(t.chatDeliveries.id, deliveryId)));
  const conn = and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, integrationId));
  if (r.ok) {
    await db.update(t.integrations).set({ consecutiveFailures: 0, lastSuccessAt: new Date(), lastError: null }).where(conn);
  } else if (r.final) {
    const err = r.error?.slice(0, 1000) ?? "Delivery failed";
    await db.update(t.integrations).set({
      consecutiveFailures: sql`${t.integrations.consecutiveFailures} + 1`,
      lastError: err,
      status: r.refused
        ? sql`CASE WHEN ${t.integrations.status} = 'connected' THEN 'error' ELSE ${t.integrations.status} END`
        : sql`CASE WHEN ${t.integrations.status} = 'connected' AND ${t.integrations.consecutiveFailures} + 1 >= ${CHAT_DISABLE_AFTER} THEN 'disabled' ELSE ${t.integrations.status} END`,
    }).where(conn);
  }
}

export async function listChatDeliveries(db: Db, workspaceId: string, limit = 50) {
  return db.select({ d: t.chatDeliveries, label: t.integrations.label }).from(t.chatDeliveries)
    .innerJoin(t.integrations, eq(t.integrations.id, t.chatDeliveries.integrationId))
    .where(eq(t.chatDeliveries.workspaceId, workspaceId)).orderBy(desc(t.chatDeliveries.createdAt)).limit(limit);
}

/** When a GitHub connection was last read (any repository), or null. */
export async function lastGithubReading(db: Db, workspaceId: string, integrationId: string) {
  const [r] = await db.select({ at: sql<Date | null>`max(${t.githubRepoSnapshots.observedAt})` }).from(t.githubRepoSnapshots)
    .where(and(eq(t.githubRepoSnapshots.workspaceId, workspaceId), eq(t.githubRepoSnapshots.integrationId, integrationId)));
  return r?.at ? new Date(r.at) : null;
}
