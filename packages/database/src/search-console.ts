/**
 * OAuth round-trip state and Search Console storage. Every function filters on workspace.
 * Credentials of a connection stay in the generic `integrations` store (encrypted envelope).
 */
import { and, asc, desc, eq, gte, lte, lt, sql } from "drizzle-orm";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "@sitesense/core";
import type { Db } from "./client";
import * as t from "./schema";

export type GscSync = typeof t.gscSyncs.$inferSelect;
export type GscRow = typeof t.gscRows.$inferSelect;

/** An OAuth authorization must come back within this time. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;

/** Records a pending authorization. Returns the `state` value to send to the provider (only its hash is stored). */
export async function createOAuthState(db: Db, workspaceId: string, s: { userId: string; provider: string; verifier: string; redirectUri: string; context?: Record<string, unknown> }, secretKey: string) {
  const state = randomToken(32);
  // Expired states are useless; drop them whenever a new one is made.
  await db.delete(t.oauthStates).where(lt(t.oauthStates.expiresAt, new Date()));
  await db.insert(t.oauthStates).values({
    workspaceId, userId: s.userId, provider: s.provider, stateHash: sha256(state), verifierEnvelope: encryptSecret(s.verifier, secretKey),
    redirectUri: s.redirectUri, context: s.context ?? {}, expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
  });
  return state;
}

/**
 * Takes (deletes) a pending authorization by its `state` value. Single use: a second call with the same
 * state returns null. Returns null when unknown, expired, or made by another user or provider.
 */
export async function consumeOAuthState(db: Db, state: string, expect: { userId: string; provider: string }, secretKey: string) {
  const [row] = await db.delete(t.oauthStates).where(eq(t.oauthStates.stateHash, sha256(state))).returning();
  if (!row || row.expiresAt.getTime() < Date.now() || row.userId !== expect.userId || row.provider !== expect.provider) return null;
  return { workspaceId: row.workspaceId, verifier: decryptSecret(row.verifierEnvelope, secretKey), redirectUri: row.redirectUri, context: row.context };
}

/** Replaces the encrypted credential of a connection (for example after an access-token refresh). */
export async function setIntegrationSecret(db: Db, workspaceId: string, id: string, secret: string, secretKey: string) {
  const r = await db.update(t.integrations).set({ credentialEnvelope: encryptSecret(secret, secretKey) })
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, id), sql`${t.integrations.status} <> 'revoked'`)).returning({ id: t.integrations.id });
  return r.length > 0;
}

/** Merges non-secret settings into a connection's config. */
export async function updateIntegrationConfig(db: Db, workspaceId: string, id: string, patch: Record<string, unknown>, label?: string) {
  const r = await db.update(t.integrations).set({ config: sql`${t.integrations.config} || ${JSON.stringify(patch)}::jsonb`, ...(label !== undefined ? { label } : {}) })
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, id), sql`${t.integrations.status} <> 'revoked'`)).returning({ id: t.integrations.id });
  return r.length > 0;
}

/** Records the outcome of using a connection, for health reports. */
export async function recordIntegrationUse(db: Db, workspaceId: string, id: string, outcome: { ok: true } | { ok: false; error: string; status?: "error" }) {
  await db.update(t.integrations).set(outcome.ok
    ? { lastSuccessAt: new Date(), lastError: null, consecutiveFailures: 0 }
    : { lastError: outcome.error.slice(0, 500), consecutiveFailures: sql`${t.integrations.consecutiveFailures} + 1`, ...(outcome.status ? { status: outcome.status } : {}) })
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, id), sql`${t.integrations.status} <> 'revoked'`));
}

export async function createGscSync(db: Db, workspaceId: string, s: { integrationId: string; siteUrl: string; startDate: string; endDate: string }) {
  const [row] = await db.insert(t.gscSyncs).values({ workspaceId, ...s }).returning();
  return row!;
}

export async function finishGscSync(db: Db, workspaceId: string, id: string, f: { status: "succeeded" | "failed"; rows: number; requests: number; error?: string | null }) {
  await db.update(t.gscSyncs).set({ ...f, error: f.error ?? null, finishedAt: new Date() }).where(and(eq(t.gscSyncs.workspaceId, workspaceId), eq(t.gscSyncs.id, id)));
}

export async function getGscSync(db: Db, workspaceId: string, id: string) {
  const [row] = await db.select().from(t.gscSyncs).where(and(eq(t.gscSyncs.workspaceId, workspaceId), eq(t.gscSyncs.id, id)));
  return row ?? null;
}

export async function listGscSyncs(db: Db, workspaceId: string, integrationId?: string, limit = 20) {
  return db.select().from(t.gscSyncs)
    .where(and(eq(t.gscSyncs.workspaceId, workspaceId), integrationId ? eq(t.gscSyncs.integrationId, integrationId) : undefined))
    .orderBy(desc(t.gscSyncs.startedAt)).limit(limit);
}

export interface GscRowInput { date: string; query: string; page: string; clicks: number; impressions: number; ctr: number; position: number }

/** Upserts Search Analytics rows: a later sync of the same day replaces the numbers (Google may revise them). */
export async function upsertGscRows(db: Db, workspaceId: string, meta: { integrationId: string; websiteId: string | null; siteUrl: string; syncId: string; fetchedAt: Date }, rows: GscRowInput[]) {
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500).map((r) => ({ workspaceId, ...meta, ...r }));
    await db.insert(t.gscRows).values(chunk).onConflictDoUpdate({
      target: [t.gscRows.integrationId, t.gscRows.siteUrl, t.gscRows.date, t.gscRows.query, t.gscRows.page],
      set: {
        clicks: sql`excluded.clicks`, impressions: sql`excluded.impressions`, ctr: sql`excluded.ctr`, position: sql`excluded.position`,
        syncId: sql`excluded.sync_id`, fetchedAt: sql`excluded.fetched_at`, websiteId: sql`excluded.website_id`,
      },
      setWhere: eq(t.gscRows.workspaceId, workspaceId),
    });
  }
}

/** Stored rows for a website (or a connection) in a date range, oldest first. */
export async function listGscRows(db: Db, workspaceId: string, f: { websiteId?: string; integrationId?: string; from?: string; to?: string; limit?: number }) {
  return db.select().from(t.gscRows).where(and(
    eq(t.gscRows.workspaceId, workspaceId),
    f.websiteId ? eq(t.gscRows.websiteId, f.websiteId) : undefined,
    f.integrationId ? eq(t.gscRows.integrationId, f.integrationId) : undefined,
    f.from ? gte(t.gscRows.date, f.from) : undefined,
    f.to ? lte(t.gscRows.date, f.to) : undefined,
  )).orderBy(asc(t.gscRows.date), asc(t.gscRows.query), asc(t.gscRows.page)).limit(f.limit ?? 200_000);
}

/** Counts and date span of stored rows per website, for "data available" messages. */
export async function gscCoverage(db: Db, workspaceId: string, websiteId: string) {
  const [r] = await db.select({ rows: sql<number>`count(*)::int`, first: sql<string | null>`min(${t.gscRows.date})::text`, last: sql<string | null>`max(${t.gscRows.date})::text`, fetchedAt: sql<Date | null>`max(${t.gscRows.fetchedAt})` })
    .from(t.gscRows).where(and(eq(t.gscRows.workspaceId, workspaceId), eq(t.gscRows.websiteId, websiteId)));
  return { rows: r?.rows ?? 0, first: r?.first ?? null, last: r?.last ?? null, fetchedAt: r?.fetchedAt ? new Date(r.fetchedAt) : null };
}

export async function countGscRowsOfSync(db: Db, workspaceId: string, syncId: string) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(t.gscRows).where(and(eq(t.gscRows.workspaceId, workspaceId), eq(t.gscRows.syncId, syncId)));
  return r?.n ?? 0;
}

/** Observed totals per query and page for a website over a date range (inclusive), for KeywordBrain. */
export async function gscPairTotals(db: Db, workspaceId: string, websiteId: string, from: string, to: string, limit = 200_000) {
  const r = t.gscRows;
  return db.select({
    query: r.query, page: r.page,
    clicks: sql<number>`sum(${r.clicks})::int`, impressions: sql<number>`sum(${r.impressions})::int`,
    positionImpressions: sql<number>`sum(${r.position} * ${r.impressions})::float8`,
  }).from(r)
    .where(and(eq(r.workspaceId, workspaceId), eq(r.websiteId, websiteId), gte(r.date, from), lte(r.date, to)))
    .groupBy(r.query, r.page)
    .orderBy(sql`sum(${r.impressions}) desc`, asc(r.query), asc(r.page))
    .limit(limit);
}

/** Observed totals per day for a website over a date range (inclusive). */
export async function gscDailyTotals(db: Db, workspaceId: string, websiteId: string, from: string, to: string) {
  const r = t.gscRows;
  return db.select({
    date: r.date, clicks: sql<number>`sum(${r.clicks})::int`, impressions: sql<number>`sum(${r.impressions})::int`,
    positionImpressions: sql<number>`sum(${r.position} * ${r.impressions})::float8`,
  }).from(r)
    .where(and(eq(r.workspaceId, workspaceId), eq(r.websiteId, websiteId), gte(r.date, from), lte(r.date, to)))
    .groupBy(r.date).orderBy(asc(r.date));
}

/** Observed totals per day and query (summed over pages) for a website, for RankSense. */
export async function gscQueryDaily(db: Db, workspaceId: string, websiteId: string, from: string, to: string, query?: string) {
  const r = t.gscRows;
  return db.select({
    date: r.date, query: r.query, clicks: sql<number>`sum(${r.clicks})::int`, impressions: sql<number>`sum(${r.impressions})::int`,
    positionImpressions: sql<number>`sum(${r.position} * ${r.impressions})::float8`,
  }).from(r)
    .where(and(eq(r.workspaceId, workspaceId), eq(r.websiteId, websiteId), gte(r.date, from), lte(r.date, to), query !== undefined ? eq(r.query, query) : undefined))
    .groupBy(r.date, r.query).orderBy(asc(r.date), asc(r.query));
}
