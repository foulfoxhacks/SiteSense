/** AI provider call log and the budget bookkeeping around it. */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "./client";
import * as t from "./schema";

export type AiCall = typeof t.aiCalls.$inferSelect;
export type AiCallInsert = Omit<typeof t.aiCalls.$inferInsert, "id" | "createdAt">;

export async function insertAiCall(db: Db, row: AiCallInsert) {
  const [r] = await db.insert(t.aiCalls).values(row).returning();
  return r!;
}

export async function listAiCalls(db: Db, workspaceId: string, limit = 50) {
  return db.select().from(t.aiCalls).where(eq(t.aiCalls.workspaceId, workspaceId)).orderBy(desc(t.aiCalls.createdAt)).limit(limit);
}

export async function getAiCall(db: Db, workspaceId: string, id: string) {
  const [r] = await db.select().from(t.aiCalls).where(and(eq(t.aiCalls.workspaceId, workspaceId), eq(t.aiCalls.id, id)));
  return r ?? null;
}

/** Totals since a time: calls by outcome, tokens and cost. */
export async function aiUsageSince(db: Db, workspaceId: string, since: Date) {
  const rows = await db.select({
    outcome: t.aiCalls.outcome,
    calls: sql<number>`count(*)::int`,
    tokens: sql<number>`coalesce(sum(${t.aiCalls.inputTokens} + ${t.aiCalls.outputTokens} + ${t.aiCalls.cacheReadTokens} + ${t.aiCalls.cacheWriteTokens}), 0)::bigint`,
    cost: sql<number>`coalesce(sum(${t.aiCalls.costMicroUsd}), 0)::bigint`,
  }).from(t.aiCalls).where(and(eq(t.aiCalls.workspaceId, workspaceId), gte(t.aiCalls.createdAt, since))).groupBy(t.aiCalls.outcome);
  const out = { calls: 0, ok: 0, tokens: 0, costMicroUsd: 0, byOutcome: {} as Record<string, number> };
  for (const r of rows) {
    out.calls += Number(r.calls); out.tokens += Number(r.tokens); out.costMicroUsd += Number(r.cost);
    out.byOutcome[r.outcome] = Number(r.calls);
    if (r.outcome === "ok") out.ok = Number(r.calls);
  }
  return out;
}

/**
 * Adds `delta` (which may be negative) to a budget's usage, never below zero and without the limit
 * check: used to settle a reservation once the real amount is known.
 */
export async function adjustBudgetUsed(db: Db, workspaceId: string, kind: "ai_tokens" | "ai_cost_cents", delta: number) {
  if (!delta) return;
  await db.update(t.resourceBudgets).set({ used: sql`greatest(0, ${t.resourceBudgets.used} + ${Math.trunc(delta)})` })
    .where(and(eq(t.resourceBudgets.workspaceId, workspaceId), eq(t.resourceBudgets.kind, kind)));
}

/**
 * How many whole cents a call of `costMicroUsd` adds to the ai_cost_cents budget. Costs are kept
 * exactly in ai_calls; the budget counts cents of the running total for the current period, so
 * many small calls are charged what they cost together instead of one cent each.
 */
export async function aiCentsToCharge(db: Db, workspaceId: string, costMicroUsd: number) {
  const [b] = await db.select({ periodStart: t.resourceBudgets.periodStart }).from(t.resourceBudgets)
    .where(and(eq(t.resourceBudgets.workspaceId, workspaceId), eq(t.resourceBudgets.kind, "ai_cost_cents")));
  const since = b?.periodStart ?? new Date(0);
  const [row] = await db.select({ cost: sql<number>`coalesce(sum(${t.aiCalls.costMicroUsd}), 0)::bigint` }).from(t.aiCalls)
    .where(and(eq(t.aiCalls.workspaceId, workspaceId), gte(t.aiCalls.createdAt, since)));
  const before = Number(row?.cost ?? 0);
  return Math.ceil((before + costMicroUsd) / 10_000) - Math.ceil(before / 10_000);
}
