/**
 * Durable Digital Twin previews (Phase E3). A preview row is held by one worker under a lease
 * (`holder`, `lease_until`, like the named leases in repo.ts) plus a fencing token (`generation`).
 * Every write a holder makes is a conditional UPDATE on (id, holder, generation, active status), so a
 * worker that stalled past its lease, or whose preview was adopted or closed, changes nothing. The
 * summary shown to people is mirrored onto remediations.preview in the same transaction.
 */
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "./client";
import * as t from "./schema";

export type PreviewRow = typeof t.previews.$inferSelect;
export type PreviewStatus = PreviewRow["status"];
export const ACTIVE_PREVIEW: PreviewStatus[] = ["queued", "building", "ready"];
export const REMEDIATION_PREVIEW_JOB = "remediation.preview";

const ms = (n: number) => sql`now() + (${Math.max(1, Math.round(n))} || ' milliseconds')::interval`;

/** Records a requested preview and closes earlier active previews of the same remediation (their holders stop serving them). */
export async function createPreviewRecord(db: Db, workspaceId: string, p: { remediationId: string; fingerprint: string; requestedBy: string | null; ttlMs: number }) {
  return db.transaction(async (tx) => {
    const closed = await tx.update(t.previews).set({ status: "closed", closedAt: new Date(), updatedAt: new Date(), error: "Replaced by a newer preview." })
      .where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.remediationId, p.remediationId), inArray(t.previews.status, ACTIVE_PREVIEW))).returning({ id: t.previews.id });
    const [row] = await tx.insert(t.previews).values({ workspaceId, remediationId: p.remediationId, fingerprint: p.fingerprint, requestedBy: p.requestedBy, status: "queued", expiresAt: sql`${ms(p.ttlMs)}` as unknown as Date }).returning();
    return { preview: row!, replaced: closed.map((c) => c.id) };
  });
}

export async function getPreviewRecord(db: Db, workspaceId: string, id: string) {
  const [r] = await db.select().from(t.previews).where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id)));
  return r ?? null;
}

/** The newest preview of a remediation, with the holder's lease state as the database sees it. */
export async function latestPreviewFor(db: Db, workspaceId: string, remediationId: string) {
  const [r] = await db.select({ p: t.previews, leaseValid: sql<boolean>`coalesce(${t.previews.leaseUntil} >= now(), false)`, expired: sql<boolean>`${t.previews.expiresAt} < now()` })
    .from(t.previews).where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.remediationId, remediationId))).orderBy(desc(t.previews.createdAt)).limit(1);
  return r ? { ...r.p, leaseValid: Boolean(r.leaseValid), pastExpiry: Boolean(r.expired) } : null;
}

/**
 * Takes a queued preview, or a building one whose holder's lease lapsed (its worker died), for
 * building. Increments the fencing token. Returns null when another live worker holds it or it ended.
 */
export async function claimPreviewForBuild(db: Db, workspaceId: string, id: string, holder: string, host: string, leaseMs: number) {
  const [r] = await db.update(t.previews).set({ status: "building", holder, host, generation: sql`${t.previews.generation} + 1`, leaseUntil: sql`${ms(leaseMs)}` as unknown as Date, updatedAt: new Date() })
    .where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id), inArray(t.previews.status, ["queued", "building"]),
      or(isNull(t.previews.holder), lt(t.previews.leaseUntil, sql`now()`), eq(t.previews.holder, holder)))).returning();
  return r ?? null;
}

/**
 * Takes over a ready preview whose holder's lease lapsed and that has not expired, if its fencing
 * token is still `expectedGeneration` (exactly one adopter per generation). The dead holder's address
 * and folder are cleared in the same update, so nobody is sent to a server that died; the adopter read
 * them beforehand and writes its own once it serves the copy.
 */
export async function claimPreviewForAdoption(db: Db, workspaceId: string, id: string, expectedGeneration: number, holder: string, host: string, leaseMs: number) {
  const [r] = await db.update(t.previews).set({ holder, host, generation: sql`${t.previews.generation} + 1`, adoptions: sql`${t.previews.adoptions} + 1`, leaseUntil: sql`${ms(leaseMs)}` as unknown as Date, url: null, dir: null, updatedAt: new Date() })
    .where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id), eq(t.previews.status, "ready"), eq(t.previews.generation, expectedGeneration),
      lt(t.previews.leaseUntil, sql`now()`), sql`${t.previews.expiresAt} > now()`)).returning();
  return r ?? null;
}

/** Fenced update by the holder of `generation`; mirrors `summary` onto remediations.preview in the same transaction. Null when the holder lost the preview. */
export async function updatePreviewFenced(db: Db, workspaceId: string, id: string, holder: string, generation: number, set: Partial<typeof t.previews.$inferInsert> & { expiresInMs?: number; leaseMs?: number }, summary?: Record<string, unknown>, how: "replace" | "patch" = "replace") {
  const { expiresInMs, leaseMs, ...rest } = set;
  return db.transaction(async (tx) => {
    const [r] = await tx.update(t.previews).set({
      ...rest, updatedAt: new Date(),
      ...(expiresInMs !== undefined ? { expiresAt: sql`${ms(expiresInMs)}` as unknown as Date } : {}),
      ...(leaseMs !== undefined ? { leaseUntil: sql`${ms(leaseMs)}` as unknown as Date } : {}),
    }).where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id), eq(t.previews.holder, holder), eq(t.previews.generation, generation), inArray(t.previews.status, ACTIVE_PREVIEW))).returning();
    if (!r) return null;
    if (summary) await (how === "replace" ? mirror(tx as unknown as Db, r, summary) : patchPreviewSummary(tx as unknown as Db, r, summary));
    return r;
  });
}

async function mirror(db: Db, r: PreviewRow, summary: Record<string, unknown>) {
  await db.update(t.remediations).set({
    preview: { ...summary, previewId: r.id, status: summary.status ?? r.status, generation: r.generation, adoptions: r.adoptions, expiresAt: r.expiresAt.toISOString(), at: new Date().toISOString() },
    updatedAt: new Date(),
  }).where(and(eq(t.remediations.workspaceId, r.workspaceId), eq(t.remediations.id, r.remediationId)));
}

/** Merges `patch` into the mirrored summary of the remediation, only while that summary is still about preview `previewId`. */
export async function patchPreviewSummary(db: Db, r: PreviewRow, patch: Record<string, unknown>) {
  await db.update(t.remediations).set({ preview: sql`coalesce(${t.remediations.preview}, '{}'::jsonb) || ${JSON.stringify({ ...patch, generation: r.generation, adoptions: r.adoptions, at: new Date().toISOString() })}::jsonb`, updatedAt: new Date() })
    .where(and(eq(t.remediations.workspaceId, r.workspaceId), eq(t.remediations.id, r.remediationId), sql`${t.remediations.preview}->>'previewId' = ${r.id}`));
}

/** Ends a preview held by `holder` at `generation` (fenced): ready/building → failed, closed or expired. */
export async function endPreviewFenced(db: Db, workspaceId: string, id: string, holder: string, generation: number, status: "failed" | "closed" | "expired" | "unsupported", error: string | null, summary?: Record<string, unknown>) {
  return db.transaction(async (tx) => {
    const [r] = await tx.update(t.previews).set({ status, error, holder: null, leaseUntil: null, closedAt: new Date(), updatedAt: new Date(), url: status === "failed" || status === "unsupported" ? undefined : null })
      .where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id), eq(t.previews.holder, holder), eq(t.previews.generation, generation), inArray(t.previews.status, ACTIVE_PREVIEW))).returning();
    if (!r) return null;
    await patchPreviewSummary(tx as unknown as Db, r, { status, ...(error ? { reason: error } : {}), ...(summary ?? {}), ...(status !== "failed" && status !== "unsupported" ? { url: null } : {}) });
    return r;
  });
}

/** Renews the lease of every active preview this worker holds. Returns what it still holds (id, generation, status). */
export async function renewPreviewLeases(db: Db, holder: string, leaseMs: number) {
  return db.update(t.previews).set({ leaseUntil: sql`${ms(leaseMs)}` as unknown as Date })
    .where(and(eq(t.previews.holder, holder), inArray(t.previews.status, ["building", "ready"])))
    .returning({ id: t.previews.id, workspaceId: t.previews.workspaceId, generation: t.previews.generation, status: t.previews.status, expiresAt: t.previews.expiresAt });
}

/** Hands one preview back (fenced): its lease ends now, so it can be adopted. */
export async function releasePreviewLease(db: Db, workspaceId: string, id: string, holder: string, generation: number) {
  const r = await db.update(t.previews).set({ leaseUntil: sql`now() - interval '1 second'` as unknown as Date, updatedAt: new Date() })
    .where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id), eq(t.previews.holder, holder), eq(t.previews.generation, generation), inArray(t.previews.status, ["building", "ready"]))).returning({ id: t.previews.id });
  return r.length > 0;
}

/** Rows by id across workspaces (a worker serves every workspace). */
export async function previewsByIds(db: Db, ids: string[]) {
  if (!ids.length) return [];
  return db.select().from(t.previews).where(inArray(t.previews.id, ids));
}

/** Gives up this worker's previews (graceful stop): their leases end now, so another worker adopts them at once. */
export async function releasePreviewLeases(db: Db, holder: string) {
  return db.update(t.previews).set({ leaseUntil: sql`now() - interval '1 second'` as unknown as Date, updatedAt: new Date() })
    .where(and(eq(t.previews.holder, holder), inArray(t.previews.status, ["building", "ready"]))).returning({ id: t.previews.id });
}

/** Ready previews whose holder's lease lapsed and that have not expired: candidates for adoption. */
export async function adoptablePreviews(db: Db, limit = 20) {
  return db.select({ id: t.previews.id, workspaceId: t.previews.workspaceId, remediationId: t.previews.remediationId, generation: t.previews.generation })
    .from(t.previews).where(and(eq(t.previews.status, "ready"), lt(t.previews.leaseUntil, sql`now()`), sql`${t.previews.expiresAt} > now()`)).limit(limit);
}

/**
 * Marks active previews past their expiry as expired: those this worker holds, and those whose holder's
 * lease lapsed (nobody serves them). Previews held by another live worker are left to that worker.
 * Returns the ended rows (with their folder and host) so the caller can stop serving and delete folders.
 */
export async function expireDuePreviews(db: Db, holder: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.update(t.previews).set({ status: "expired", holder: null, leaseUntil: null, closedAt: new Date(), updatedAt: new Date(), url: null })
      .where(and(inArray(t.previews.status, ACTIVE_PREVIEW), sql`${t.previews.expiresAt} < now()`, sql`${t.previews.kind} IS DISTINCT FROM 'source'`,
        or(isNull(t.previews.holder), eq(t.previews.holder, holder), lt(t.previews.leaseUntil, sql`now()`)))).returning();
    for (const r of rows) await patchPreviewSummary(tx as unknown as Db, r, { status: "expired", url: null, reason: "The preview reached its time limit and was closed; its copy was deleted." });
    return rows;
  });
}

/** Ends a preview whose build job died (the worker stopped on its last attempt). */
export async function failAbandonedPreview(db: Db, workspaceId: string, id: string, error: string) {
  return db.transaction(async (tx) => {
    const [r] = await tx.update(t.previews).set({ status: "failed", error, holder: null, leaseUntil: null, closedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(t.previews.workspaceId, workspaceId), eq(t.previews.id, id), inArray(t.previews.status, ["queued", "building"]))).returning();
    if (r) await patchPreviewSummary(tx as unknown as Db, r, { status: "failed", reason: error });
    return r ?? null;
  });
}

/** Folders on `host` that an active preview still names: the sweep keeps these. */
export async function activePreviewDirs(db: Db, host: string) {
  const rows = await db.select({ dir: t.previews.dir }).from(t.previews).where(and(inArray(t.previews.status, ACTIVE_PREVIEW), eq(t.previews.host, host)));
  return rows.map((r) => r.dir).filter((d): d is string => !!d);
}
