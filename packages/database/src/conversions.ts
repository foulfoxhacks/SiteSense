/**
 * ConversionPilot storage: tracking settings, events, goals, funnels, experiments and exposures.
 * Every function that reads or changes tenant data filters on workspace, except the ingestion
 * lookups by public site key (the key identifies the website) and the global retention purge.
 */
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import { randomToken } from "@sitesense/core";
import type { Db } from "./client";
import * as t from "./schema";

export type ConversionSite = typeof t.conversionSites.$inferSelect;
export type ConversionGoal = typeof t.conversionGoals.$inferSelect;
export type ConversionFunnel = typeof t.conversionFunnels.$inferSelect;
export type Experiment = typeof t.experiments.$inferSelect;

export async function getConversionSite(db: Db, workspaceId: string, websiteId: string) {
  const [r] = await db.select().from(t.conversionSites).where(and(eq(t.conversionSites.workspaceId, workspaceId), eq(t.conversionSites.websiteId, websiteId)));
  return r ?? null;
}

export async function listConversionSites(db: Db, workspaceId: string) {
  return db.select().from(t.conversionSites).where(eq(t.conversionSites.workspaceId, workspaceId)).orderBy(asc(t.conversionSites.createdAt));
}

/** Ingestion: the settings behind a public site key (any workspace). */
export async function conversionSiteByKey(db: Db, siteKey: string) {
  const [r] = await db.select().from(t.conversionSites).where(eq(t.conversionSites.siteKey, siteKey));
  return r ?? null;
}

/** Ingestion (CORS preflight): whether any enabled site accepts events from this origin. */
export async function originAcceptedAnywhere(db: Db, origin: string) {
  const res = await db.execute(sql`SELECT 1 FROM conversion_sites WHERE enabled AND allowed_origins @> ${JSON.stringify([origin])}::jsonb LIMIT 1`);
  return res.rows.length > 0;
}

export async function createConversionSite(db: Db, workspaceId: string, c: { websiteId: string; allowedOrigins: string[]; createdBy?: string }) {
  const [r] = await db.insert(t.conversionSites).values({ workspaceId, websiteId: c.websiteId, siteKey: randomToken(18), allowedOrigins: c.allowedOrigins, createdBy: c.createdBy }).returning();
  return r!;
}

export async function updateConversionSite(db: Db, workspaceId: string, id: string, patch: Partial<Pick<ConversionSite, "enabled" | "identity" | "allowedOrigins" | "retentionDays">>) {
  const r = await db.update(t.conversionSites).set(patch).where(and(eq(t.conversionSites.workspaceId, workspaceId), eq(t.conversionSites.id, id))).returning({ id: t.conversionSites.id });
  return r.length > 0;
}

export async function insertConversionEvent(db: Db, e: { workspaceId: string; siteId: string; type: "pageview" | "event"; name: string | null; path: string; referrerHost: string | null; visitorId: string | null }) {
  await db.insert(t.conversionEvents).values(e);
}

/** Records the first exposure of a visitor to an experiment; later ones are ignored. Returns true when new. */
export async function recordExposure(db: Db, e: { workspaceId: string; experimentId: string; visitorId: string; variant: string }) {
  const r = await db.insert(t.experimentExposures).values(e).onConflictDoNothing().returning({ v: t.experimentExposures.visitorId });
  return r.length > 0;
}

/** Deletes events and exposures older than each site's retention. Returns the number of rows removed. */
export async function purgeExpiredConversionData(db: Db) {
  const ev = await db.execute(sql`DELETE FROM conversion_events e USING conversion_sites s
    WHERE e.site_id = s.id AND e.received_at < now() - make_interval(days => s.retention_days) RETURNING e.id`);
  const ex = await db.execute(sql`DELETE FROM experiment_exposures x USING experiments p, conversion_sites s
    WHERE x.experiment_id = p.id AND p.site_id = s.id AND x.first_seen_at < now() - make_interval(days => s.retention_days) RETURNING x.visitor_id`);
  return ev.rows.length + ex.rows.length;
}

/** Deletes every collected event and exposure of one site, keeping its settings, goals and experiments. */
export async function purgeConversionSite(db: Db, workspaceId: string, siteId: string) {
  return db.transaction(async (tx) => {
    const ev = await tx.delete(t.conversionEvents).where(and(eq(t.conversionEvents.workspaceId, workspaceId), eq(t.conversionEvents.siteId, siteId))).returning({ id: t.conversionEvents.id });
    const ex = await tx.execute(sql`DELETE FROM experiment_exposures x USING experiments p
      WHERE x.experiment_id = p.id AND p.site_id = ${siteId} AND p.workspace_id = ${workspaceId} RETURNING x.visitor_id`);
    return ev.length + ex.rows.length;
  });
}

// ---- Goals, funnels, experiments ---------------------------------------------------------------------

export async function createGoal(db: Db, workspaceId: string, g: { siteId: string; name: string; kind: "path" | "event"; match: string }) {
  const [r] = await db.insert(t.conversionGoals).values({ workspaceId, ...g }).returning();
  return r!;
}
export async function listGoals(db: Db, workspaceId: string, siteId: string) {
  return db.select().from(t.conversionGoals).where(and(eq(t.conversionGoals.workspaceId, workspaceId), eq(t.conversionGoals.siteId, siteId))).orderBy(asc(t.conversionGoals.createdAt));
}
export async function deleteGoal(db: Db, workspaceId: string, id: string) {
  return (await db.delete(t.conversionGoals).where(and(eq(t.conversionGoals.workspaceId, workspaceId), eq(t.conversionGoals.id, id))).returning({ id: t.conversionGoals.id })).length > 0;
}

export async function createFunnel(db: Db, workspaceId: string, f: { siteId: string; name: string; steps: Array<{ kind: "path" | "event"; match: string }> }) {
  const [r] = await db.insert(t.conversionFunnels).values({ workspaceId, ...f }).returning();
  return r!;
}
export async function listFunnels(db: Db, workspaceId: string, siteId: string) {
  return db.select().from(t.conversionFunnels).where(and(eq(t.conversionFunnels.workspaceId, workspaceId), eq(t.conversionFunnels.siteId, siteId))).orderBy(asc(t.conversionFunnels.createdAt));
}
export async function deleteFunnel(db: Db, workspaceId: string, id: string) {
  return (await db.delete(t.conversionFunnels).where(and(eq(t.conversionFunnels.workspaceId, workspaceId), eq(t.conversionFunnels.id, id))).returning({ id: t.conversionFunnels.id })).length > 0;
}

export async function createExperiment(db: Db, workspaceId: string, e: { siteId: string; key: string; name: string; variants: string[]; goalId: string; createdBy?: string }) {
  const [r] = await db.insert(t.experiments).values({ workspaceId, ...e }).returning();
  return r!;
}
export async function listExperiments(db: Db, workspaceId: string, siteId?: string) {
  return db.select().from(t.experiments)
    .where(siteId ? and(eq(t.experiments.workspaceId, workspaceId), eq(t.experiments.siteId, siteId)) : eq(t.experiments.workspaceId, workspaceId))
    .orderBy(desc(t.experiments.createdAt));
}
export async function getExperiment(db: Db, workspaceId: string, id: string) {
  const [r] = await db.select().from(t.experiments).where(and(eq(t.experiments.workspaceId, workspaceId), eq(t.experiments.id, id)));
  return r ?? null;
}
/** Ingestion: a running experiment of a site by its key. */
export async function runningExperimentByKey(db: Db, siteId: string, key: string) {
  const [r] = await db.select().from(t.experiments).where(and(eq(t.experiments.siteId, siteId), eq(t.experiments.key, key), eq(t.experiments.status, "running")));
  return r ?? null;
}
export async function countRunningExperiments(db: Db, workspaceId: string) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(t.experiments).where(and(eq(t.experiments.workspaceId, workspaceId), eq(t.experiments.status, "running")));
  return r?.n ?? 0;
}
/** Compare-and-set status change. */
export async function setExperimentStatus(db: Db, workspaceId: string, id: string, from: Experiment["status"], to: Experiment["status"]) {
  const now = new Date();
  const r = await db.update(t.experiments).set({ status: to, ...(to === "running" ? { startedAt: now } : {}), ...(to === "stopped" ? { stoppedAt: now } : {}) })
    .where(and(eq(t.experiments.workspaceId, workspaceId), eq(t.experiments.id, id), eq(t.experiments.status, from))).returning({ id: t.experiments.id });
  return r.length > 0;
}
export async function deleteExperiment(db: Db, workspaceId: string, id: string) {
  return (await db.delete(t.experiments).where(and(eq(t.experiments.workspaceId, workspaceId), eq(t.experiments.id, id))).returning({ id: t.experiments.id })).length > 0;
}

// ---- Reports -------------------------------------------------------------------------------------------

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** SQL condition for events (alias e) matching a goal or funnel step. Mirrors matchesStep(). */
export function stepCondition(step: { kind: "path" | "event"; match: string }): SQL {
  if (step.kind === "event") return sql`(e.type = 'event' AND e.name = ${step.match})`;
  if (step.match.endsWith("*")) return sql`(e.type = 'pageview' AND e.path LIKE ${likeEscape(step.match.slice(0, -1)) + "%"} ESCAPE '\\')`;
  return sql`(e.type = 'pageview' AND e.path = ${step.match})`;
}

export interface Period { from: Date; to: Date }

export async function conversionOverview(db: Db, workspaceId: string, siteId: string, p: Period) {
  const where = sql`e.workspace_id = ${workspaceId} AND e.site_id = ${siteId} AND e.received_at >= ${p.from.toISOString()} AND e.received_at < ${p.to.toISOString()}`;
  const [totals] = (await db.execute(sql`SELECT count(*) FILTER (WHERE type = 'pageview')::int AS pageviews, count(*) FILTER (WHERE type = 'event')::int AS events,
    count(DISTINCT visitor_id)::int AS visitors, max(received_at) AS "lastAt" FROM conversion_events e WHERE ${where}`)).rows as Array<{ pageviews: number; events: number; visitors: number; lastAt: string | null }>;
  const daily = (await db.execute(sql`SELECT to_char(date_trunc('day', received_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
    count(*) FILTER (WHERE type = 'pageview')::int AS pageviews, count(*) FILTER (WHERE type = 'event')::int AS events
    FROM conversion_events e WHERE ${where} GROUP BY 1 ORDER BY 1`)).rows as Array<{ day: string; pageviews: number; events: number }>;
  const pages = (await db.execute(sql`SELECT path, count(*)::int AS n FROM conversion_events e WHERE ${where} AND type = 'pageview' GROUP BY path ORDER BY n DESC, path LIMIT 20`)).rows as Array<{ path: string; n: number }>;
  const referrers = (await db.execute(sql`SELECT referrer_host AS host, count(*)::int AS n FROM conversion_events e WHERE ${where} AND referrer_host IS NOT NULL GROUP BY referrer_host ORDER BY n DESC, referrer_host LIMIT 20`)).rows as Array<{ host: string; n: number }>;
  const topEvents = (await db.execute(sql`SELECT name, count(*)::int AS n FROM conversion_events e WHERE ${where} AND type = 'event' GROUP BY name ORDER BY n DESC, name LIMIT 20`)).rows as Array<{ name: string; n: number }>;
  return {
    pageviews: Number(totals?.pageviews ?? 0), events: Number(totals?.events ?? 0), visitors: Number(totals?.visitors ?? 0),
    lastAt: totals?.lastAt ? new Date(totals.lastAt) : null, daily, pages, referrers, topEvents,
  };
}

/** Per goal: matching events, and distinct visitors with a matching event (only counts events that carry a visitor id). */
export async function goalCounts(db: Db, workspaceId: string, siteId: string, goals: ConversionGoal[], p: Period) {
  return Promise.all(goals.map(async (g) => {
    const [r] = (await db.execute(sql`SELECT count(*)::int AS conversions, count(DISTINCT visitor_id)::int AS visitors FROM conversion_events e
      WHERE e.workspace_id = ${workspaceId} AND e.site_id = ${siteId} AND e.received_at >= ${p.from.toISOString()} AND e.received_at < ${p.to.toISOString()} AND ${stepCondition(g)}`)).rows as Array<{ conversions: number; visitors: number }>;
    return { goal: g, conversions: Number(r?.conversions ?? 0), visitors: Number(r?.visitors ?? 0) };
  }));
}

export const FUNNEL_EVENT_LIMIT = 200_000;

/** Events with a visitor id in a period, oldest first, for funnel analysis. `truncated` when the limit cut them. */
export async function funnelEvents(db: Db, workspaceId: string, siteId: string, p: Period, limit = FUNNEL_EVENT_LIMIT) {
  const rows = await db.select({ type: t.conversionEvents.type, name: t.conversionEvents.name, path: t.conversionEvents.path, visitorId: t.conversionEvents.visitorId, at: t.conversionEvents.receivedAt })
    .from(t.conversionEvents)
    .where(and(eq(t.conversionEvents.workspaceId, workspaceId), eq(t.conversionEvents.siteId, siteId), sql`${t.conversionEvents.visitorId} IS NOT NULL`,
      sql`${t.conversionEvents.receivedAt} >= ${p.from.toISOString()}`, sql`${t.conversionEvents.receivedAt} < ${p.to.toISOString()}`))
    .orderBy(asc(t.conversionEvents.receivedAt)).limit(limit + 1);
  return { events: rows.slice(0, limit), truncated: rows.length > limit };
}

/**
 * Per variant: visitors exposed, and of those, visitors with an event matching the goal at or after
 * their first exposure.
 */
export async function experimentCounts(db: Db, workspaceId: string, exp: Experiment, goal: ConversionGoal) {
  const rows = (await db.execute(sql`SELECT x.variant, count(*)::int AS exposures,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM conversion_events e WHERE e.site_id = ${exp.siteId} AND e.visitor_id = x.visitor_id
        AND e.received_at >= x.first_seen_at AND ${stepCondition(goal)}))::int AS conversions
    FROM experiment_exposures x WHERE x.workspace_id = ${workspaceId} AND x.experiment_id = ${exp.id} GROUP BY x.variant`)).rows as Array<{ variant: string; exposures: number; conversions: number }>;
  return exp.variants.map((v) => {
    const r = rows.find((x) => x.variant === v);
    return { variant: v, exposures: Number(r?.exposures ?? 0), conversions: Number(r?.conversions ?? 0) };
  });
}
