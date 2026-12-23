/**
 * PublishPilot storage. Every status change is one conditional UPDATE (status in the expected set,
 * in this workspace), so two people or a person and the worker cannot both win a transition.
 * Permission checks live in the caller (packages/autopilot/src/publish.ts); this layer enforces the
 * state machine and writes the audit trail in the same transaction as the change.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Role } from "@sitesense/policies";
import type { Db } from "./client";
import * as t from "./schema";

export const PUBLISH_JOB = "social.publish";
export type SocialPost = typeof t.socialPosts.$inferSelect;
export type SocialPostStatus = SocialPost["status"];
export const MAX_POST_CHARS = 5000;
/** Statuses a person may still cancel. */
export const CANCELLABLE: SocialPostStatus[] = ["draft", "in_review", "rejected", "scheduled"];
const EDITABLE: SocialPostStatus[] = ["draft", "in_review", "rejected"];

export interface PostContent { integrationId: string; provider: string; text: string; visibility: string; language: string | null }

export function postContentHash(c: PostContent) {
  return createHash("sha256").update(JSON.stringify([c.provider, c.integrationId, c.text, c.visibility, c.language ?? ""])).digest("hex");
}

type Actor = { kind: "user" | "system"; id: string };
const auditRow = (workspaceId: string, actor: Actor, action: string, postId: string, data?: Record<string, unknown>) =>
  ({ workspaceId, actorKind: actor.kind, actorId: actor.id, action, target: `social_post:${postId}`, data: data ?? null });

export async function insertSocialPost(db: Db, workspaceId: string, c: PostContent & { createdBy: string; sourceDraftId?: string | null }) {
  return db.transaction(async (tx) => {
    const [p] = await tx.insert(t.socialPosts).values({ workspaceId, ...c, contentHash: postContentHash(c) }).returning();
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "user", id: c.createdBy }, "social.post.create", p!.id, { provider: c.provider, integrationId: c.integrationId, contentHash: p!.contentHash }));
    return p!;
  });
}

export async function getSocialPost(db: Db, workspaceId: string, id: string) {
  const [p] = await db.select().from(t.socialPosts).where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id)));
  return p ?? null;
}

export async function listSocialPosts(db: Db, workspaceId: string, statuses?: SocialPostStatus[], limit = 100) {
  return db.select().from(t.socialPosts)
    .where(and(eq(t.socialPosts.workspaceId, workspaceId), statuses?.length ? inArray(t.socialPosts.status, statuses) : undefined))
    .orderBy(desc(t.socialPosts.updatedAt)).limit(limit);
}

export async function listPostApprovals(db: Db, workspaceId: string, postId: string) {
  return db.select().from(t.socialPostApprovals).where(and(eq(t.socialPostApprovals.workspaceId, workspaceId), eq(t.socialPostApprovals.postId, postId))).orderBy(desc(t.socialPostApprovals.createdAt));
}

export async function postAuditTrail(db: Db, workspaceId: string, postId: string) {
  return db.select().from(t.auditEvents).where(and(eq(t.auditEvents.workspaceId, workspaceId), eq(t.auditEvents.target, `social_post:${postId}`))).orderBy(t.auditEvents.createdAt);
}

/** Changes the content. Allowed in draft, in_review and rejected; the post goes back to draft, so it needs review again. */
export async function editSocialPost(db: Db, workspaceId: string, id: string, actorId: string, c: Pick<PostContent, "text" | "visibility" | "language">) {
  return db.transaction(async (tx) => {
    const [cur] = await tx.select().from(t.socialPosts).where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id)));
    if (!cur || !EDITABLE.includes(cur.status)) return null;
    const hash = postContentHash({ integrationId: cur.integrationId ?? "", provider: cur.provider, ...c });
    const [p] = await tx.update(t.socialPosts).set({ ...c, contentHash: hash, status: "draft", submittedAt: null, reviewedBy: null, reviewedAt: null, reviewNote: null, updatedAt: new Date() })
      .where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id), inArray(t.socialPosts.status, EDITABLE), eq(t.socialPosts.contentHash, cur.contentHash))).returning();
    if (!p) return null;
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "user", id: actorId }, "social.post.edit", id, { from: cur.status, contentHash: hash }));
    return p;
  });
}

export async function submitSocialPost(db: Db, workspaceId: string, id: string, actorId: string) {
  return transition(db, workspaceId, id, ["draft", "rejected"], { status: "in_review", submittedAt: new Date(), reviewNote: null }, { kind: "user", id: actorId }, "social.post.submit");
}

export async function rejectSocialPost(db: Db, workspaceId: string, id: string, actorId: string, note: string) {
  return transition(db, workspaceId, id, ["in_review"], { status: "rejected", reviewedBy: actorId, reviewedAt: new Date(), reviewNote: note.slice(0, 1000) }, { kind: "user", id: actorId }, "social.post.reject", { note: note.slice(0, 1000) });
}

/** Cancels a post that has not started publishing. A scheduled post's job then finds it cancelled and does nothing. */
export async function cancelSocialPost(db: Db, workspaceId: string, id: string, actorId: string) {
  return transition(db, workspaceId, id, CANCELLABLE, { status: "cancelled", cancelledBy: actorId }, { kind: "user", id: actorId }, "social.post.cancel");
}

/**
 * Records the approval and schedules the post, in one transaction. The approval row carries the
 * content hash the reviewer saw; `expectedHash` must still be the post's hash, so an edit made while
 * the reviewer was reading is not approved by mistake.
 */
export async function approveSocialPost(db: Db, workspaceId: string, id: string, approver: { id: string; name: string; role: Role }, expectedHash: string, publishAt: Date) {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [p] = await tx.update(t.socialPosts).set({ status: "scheduled", reviewedBy: approver.id, reviewedAt: now, reviewNote: null, publishAt, updatedAt: now })
      .where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id), eq(t.socialPosts.status, "in_review"), eq(t.socialPosts.contentHash, expectedHash))).returning();
    if (!p) return null;
    const [a] = await tx.insert(t.socialPostApprovals).values({ workspaceId, postId: id, approvedBy: approver.id, approverName: approver.name, role: approver.role, contentHash: expectedHash, publishAt }).returning();
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "user", id: approver.id }, "social.post.approve", id, { approvalId: a!.id, role: approver.role, contentHash: expectedHash, publishAt: publishAt.toISOString(), selfApproved: p.createdBy === approver.id }));
    return { post: p, approval: a! };
  });
}

export async function setPostJob(db: Db, workspaceId: string, id: string, jobId: string) {
  await db.update(t.socialPosts).set({ jobId }).where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id)));
}

/**
 * The publish job's gate. Moves scheduled → publishing only when the publish time has come and an
 * approval exists whose content hash equals the post's current hash and whose approver is still a
 * member with one of `approverRoles`. Returns the post and approval, or why it did not move.
 */
export async function claimPostForPublishing(db: Db, workspaceId: string, id: string, approverRoles: readonly Role[]) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(t.socialPosts).where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id))).for("update");
    if (!p) return { ok: false as const, reason: "deleted" };
    if (p.status !== "scheduled") return { ok: false as const, reason: `already ${p.status}` };
    if (p.publishAt && p.publishAt.getTime() > Date.now() + 1000) return { ok: false as const, reason: "not yet", publishAt: p.publishAt, provider: p.provider, integrationId: p.integrationId };
    const [a] = await tx.select({ a: t.socialPostApprovals, role: t.memberships.role }).from(t.socialPostApprovals)
      .innerJoin(t.memberships, and(eq(t.memberships.workspaceId, t.socialPostApprovals.workspaceId), eq(t.memberships.userId, t.socialPostApprovals.approvedBy)))
      .where(and(eq(t.socialPostApprovals.workspaceId, workspaceId), eq(t.socialPostApprovals.postId, id), eq(t.socialPostApprovals.contentHash, p.contentHash), inArray(t.memberships.role, [...approverRoles])))
      .orderBy(desc(t.socialPostApprovals.createdAt)).limit(1);
    if (!a) {
      await tx.update(t.socialPosts).set({ status: "failed", error: "No valid approval for this content: nothing was published.", updatedAt: new Date() }).where(eq(t.socialPosts.id, id));
      await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "system", id: "publish-job" }, "social.post.refused", id, { reason: "no matching approval", contentHash: p.contentHash }));
      return { ok: false as const, reason: "no approval" };
    }
    const [q] = await tx.update(t.socialPosts).set({ status: "publishing", attempts: sql`${t.socialPosts.attempts} + 1`, updatedAt: new Date() }).where(eq(t.socialPosts.id, id)).returning();
    return { ok: true as const, post: q!, approval: a.a };
  });
}

/** Result of one publishing attempt. `retry` puts the post back to scheduled for the job's next attempt. */
export async function finishPublishing(db: Db, workspaceId: string, id: string, r: { ok: true; externalId: string; externalUrl: string | null } | { ok: false; retry: boolean; error: string }) {
  return db.transaction(async (tx) => {
    const now = new Date();
    const set = r.ok ? { status: "published" as const, externalId: r.externalId, externalUrl: r.externalUrl, publishedAt: now, error: null, updatedAt: now }
      : { status: r.retry ? "scheduled" as const : "failed" as const, error: r.error.slice(0, 1000), updatedAt: now };
    const [p] = await tx.update(t.socialPosts).set(set).where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id), eq(t.socialPosts.status, "publishing"))).returning();
    if (!p) return null;
    if (r.ok || !r.retry) await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "system", id: "publish-job" }, r.ok ? "social.post.published" : "social.post.failed", id, r.ok ? { externalId: r.externalId, externalUrl: r.externalUrl } : { error: r.error.slice(0, 500) }));
    return p;
  });
}

async function transition(db: Db, workspaceId: string, id: string, from: SocialPostStatus[], set: Partial<typeof t.socialPosts.$inferInsert>, actor: Actor, action: string, data?: Record<string, unknown>) {
  return db.transaction(async (tx) => {
    const [p] = await tx.update(t.socialPosts).set({ ...set, updatedAt: new Date() })
      .where(and(eq(t.socialPosts.workspaceId, workspaceId), eq(t.socialPosts.id, id), inArray(t.socialPosts.status, from))).returning();
    if (!p) return null;
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, actor, action, id, data));
    return p;
  });
}
