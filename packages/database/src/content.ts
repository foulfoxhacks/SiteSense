/**
 * ContentForge drafts. A draft is AI-generated text for a person to review; SiteSense never publishes
 * or applies it. Status changes are conditional updates, so two reviewers cannot both act on one draft.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "./client";
import * as t from "./schema";

export type ContentDraft = typeof t.contentDrafts.$inferSelect;
export type ContentDraftInsert = Omit<typeof t.contentDrafts.$inferInsert, "id" | "createdAt" | "status" | "editedBy" | "editedAt" | "reviewedBy" | "reviewedAt" | "reviewNote">;
export const MAX_DRAFT_CHARS = 50_000;

export async function insertContentDraft(db: Db, row: ContentDraftInsert) {
  const [r] = await db.insert(t.contentDrafts).values({ ...row, status: "draft" }).returning();
  return r!;
}

export async function listContentDrafts(db: Db, workspaceId: string, opts: { status?: ContentDraft["status"][]; limit?: number } = {}) {
  const where = [eq(t.contentDrafts.workspaceId, workspaceId)];
  if (opts.status?.length) where.push(inArray(t.contentDrafts.status, opts.status));
  return db.select().from(t.contentDrafts).where(and(...where)).orderBy(desc(t.contentDrafts.createdAt)).limit(opts.limit ?? 100);
}

export async function getContentDraft(db: Db, workspaceId: string, id: string) {
  const [r] = await db.select().from(t.contentDrafts).where(and(eq(t.contentDrafts.workspaceId, workspaceId), eq(t.contentDrafts.id, id)));
  return r ?? null;
}

/**
 * Saves a person's edit. Editing an approved draft returns it to "draft", so an approval always
 * refers to the text that was reviewed. Discarded drafts cannot be edited. Returns null when refused.
 */
export async function editContentDraft(db: Db, workspaceId: string, id: string, body: string, userId: string) {
  if (!body.trim() || body.length > MAX_DRAFT_CHARS) return null;
  const [r] = await db.update(t.contentDrafts)
    .set({ body, editedBy: userId, editedAt: new Date(), status: "draft", reviewedBy: null, reviewedAt: null, reviewNote: null })
    .where(and(eq(t.contentDrafts.workspaceId, workspaceId), eq(t.contentDrafts.id, id), inArray(t.contentDrafts.status, ["draft", "approved"])))
    .returning();
  return r ?? null;
}

/** Records a person's review of a draft that is still a draft. Returns null when it was already reviewed. */
export async function reviewContentDraft(db: Db, workspaceId: string, id: string, decision: "approved" | "discarded", userId: string, note?: string) {
  const [r] = await db.update(t.contentDrafts)
    .set({ status: decision, reviewedBy: userId, reviewedAt: new Date(), reviewNote: note?.trim().slice(0, 1000) || null })
    .where(and(eq(t.contentDrafts.workspaceId, workspaceId), eq(t.contentDrafts.id, id), eq(t.contentDrafts.status, "draft")))
    .returning();
  return r ?? null;
}

/** Display name of the person who edited or reviewed a draft. */
export async function userDisplayName(db: Db, id: string) {
  const [r] = await db.select({ name: t.users.name }).from(t.users).where(eq(t.users.id, id));
  return r?.name ?? null;
}
