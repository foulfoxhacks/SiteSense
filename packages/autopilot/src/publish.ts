/**
 * PublishPilot: social posts go draft → review → human approval → scheduled publish job.
 *
 * Rules enforced here and in packages/database/src/publish.ts:
 * - Drafting, editing and submitting need `project.write`; approving and rejecting need `post.publish`
 *   (owners and admins). Only a signed-in person can approve: API keys and agents never hold
 *   `post.publish`.
 * - Approval writes an approval record with the content hash the reviewer saw. The publish job
 *   publishes only if such a record matches the post's current content and its approver is still an
 *   owner or admin; otherwise the post fails with "nothing was published".
 * - Every change is audit-logged. Scheduled posts can be cancelled until the job starts.
 * - Quotas: the workspace `publish_posts` budget (0 by default, so nothing can publish until an admin
 *   sets a limit) and a per-provider rate on the Execution Fabric.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { MASTODON_PROVIDER, MASTODON_VISIBILITIES, MastodonError, mastodonLength, mastodonPost, mastodonSettings } from "@sitesense/integrations";
import { ROLES, roleHas, type Role } from "@sitesense/policies";

export type PublishProvider = typeof MASTODON_PROVIDER;
export const PUBLISH_PROVIDERS = [MASTODON_PROVIDER] as const;
/** Per-provider quota on the Execution Fabric: at most this many publish attempts per connection per period. */
export const PUBLISH_RATE: Record<PublishProvider, { limit: number; periodMs: number }> = { mastodon: { limit: 30, periodMs: 3_600_000 } };
export const MAX_SCHEDULE_AHEAD_MS = 90 * 86_400_000;
const APPROVER_ROLES = ROLES.filter((r) => roleHas(r, "post.publish"));

export class PublishError extends Error {
  constructor(message: string, readonly code: "forbidden" | "invalid" | "not-found" | "conflict") { super(message); }
}

export interface Person { id: string; role: Role; name: string }

function need(p: Person, perm: "project.write" | "post.publish") {
  if (!roleHas(p.role, perm)) throw new PublishError(perm === "post.publish" ? "Only owners and admins can approve or reject posts." : "You cannot write posts in this workspace.", "forbidden");
}

async function connection(db: Db, workspaceId: string, integrationId: string) {
  const c = (await repo.listIntegrations(db, workspaceId)).find((r) => r.id === integrationId && (PUBLISH_PROVIDERS as readonly string[]).includes(r.provider) && r.status !== "revoked");
  if (!c) throw new PublishError("Choose a connected social account.", "not-found");
  return c;
}

/** Checks text, visibility and language against the provider's documented limits. */
export function checkPostContent(provider: string, config: Record<string, unknown>, c: { text: string; visibility: string; language: string | null }) {
  const errors: string[] = [];
  const text = c.text.trim();
  if (!text) errors.push("Write the post.");
  if (text.length > repo.MAX_POST_CHARS) errors.push(`At most ${repo.MAX_POST_CHARS} characters.`);
  if (provider === MASTODON_PROVIDER) {
    const s = mastodonSettings(config);
    const n = mastodonLength(text, s.charactersPerUrl);
    if (n > s.maxCharacters) errors.push(`This instance allows ${s.maxCharacters} characters; the post has ${n} (each link counts as ${s.charactersPerUrl}).`);
    if (!(MASTODON_VISIBILITIES as readonly string[]).includes(c.visibility)) errors.push("Choose who can see the post.");
  }
  if (c.language !== null && !/^[a-z]{2}$/.test(c.language)) errors.push("Language must be a two-letter code such as en.");
  return errors;
}

export async function createPost(db: Db, workspaceId: string, who: Person, input: { integrationId: string; text: string; visibility: string; language?: string | null; sourceDraftId?: string | null }) {
  need(who, "project.write");
  const c = await connection(db, workspaceId, input.integrationId);
  const content = { text: input.text.trim(), visibility: input.visibility, language: input.language?.trim() || null };
  const errors = checkPostContent(c.provider, c.config, content);
  if (errors.length) throw new PublishError(errors.join(" "), "invalid");
  return repo.insertSocialPost(db, workspaceId, { integrationId: c.id, provider: c.provider, ...content, createdBy: who.id, sourceDraftId: input.sourceDraftId ?? null });
}

export async function editPost(db: Db, workspaceId: string, who: Person, id: string, input: { text: string; visibility: string; language?: string | null }) {
  need(who, "project.write");
  const cur = await repo.getSocialPost(db, workspaceId, id);
  if (!cur) throw new PublishError("Post not found.", "not-found");
  const c = await connection(db, workspaceId, cur.integrationId ?? "");
  const content = { text: input.text.trim(), visibility: input.visibility, language: input.language?.trim() || null };
  const errors = checkPostContent(c.provider, c.config, content);
  if (errors.length) throw new PublishError(errors.join(" "), "invalid");
  const p = await repo.editSocialPost(db, workspaceId, id, who.id, content);
  if (!p) throw new PublishError(`A post that is ${cur.status.replace("_", " ")} cannot be edited.`, "conflict");
  return p;
}

export async function submitPost(db: Db, workspaceId: string, who: Person, id: string) {
  need(who, "project.write");
  const p = await repo.submitSocialPost(db, workspaceId, id, who.id);
  if (!p) throw new PublishError("Only drafts and rejected posts can be sent for review.", "conflict");
  await repo.notify(db, workspaceId, { kind: "approval", severity: "info", title: "A post is waiting for approval", body: p.text.slice(0, 200), link: `/app/publish/${p.id}`, dedupeKey: `post-review:${p.id}:${p.contentHash}` });
  return p;
}

export async function rejectPost(db: Db, workspaceId: string, who: Person, id: string, note: string) {
  need(who, "post.publish");
  const p = await repo.rejectSocialPost(db, workspaceId, id, who.id, note.trim() || "Rejected");
  if (!p) throw new PublishError("Only posts in review can be rejected.", "conflict");
  return p;
}

/**
 * Approves exactly the content the reviewer saw (`expectedHash`) and schedules the publish job for
 * `publishAt` (now or later). The job is idempotent per approval.
 */
export async function approvePost(db: Db, workspaceId: string, who: Person, id: string, expectedHash: string, publishAt: Date) {
  need(who, "post.publish");
  const now = Date.now();
  if (!Number.isFinite(publishAt.getTime())) throw new PublishError("Choose when to publish.", "invalid");
  if (publishAt.getTime() > now + MAX_SCHEDULE_AHEAD_MS) throw new PublishError("Posts can be scheduled at most 90 days ahead.", "invalid");
  const at = publishAt.getTime() < now ? new Date(now) : publishAt;
  const cur = await repo.getSocialPost(db, workspaceId, id);
  if (!cur) throw new PublishError("Post not found.", "not-found");
  const c = await connection(db, workspaceId, cur.integrationId ?? "");
  const errors = checkPostContent(c.provider, c.config, cur);
  if (errors.length) throw new PublishError(errors.join(" "), "invalid");
  const r = await repo.approveSocialPost(db, workspaceId, id, who, expectedHash, at);
  if (!r) throw new PublishError("The post changed or is no longer in review; reload it and review again.", "conflict");
  const job = await repo.enqueueJob(db, workspaceId, repo.PUBLISH_JOB, { postId: id, approvalId: r.approval.id }, publishJobOptions(c.provider, c.id, at, `social-publish:${r.approval.id}`));
  await repo.setPostJob(db, workspaceId, id, job.id);
  return { ...r, jobId: job.id };
}

/** The author (with project.write) or an approver can cancel until publishing starts. */
export async function cancelPost(db: Db, workspaceId: string, who: Person, id: string) {
  const cur = await repo.getSocialPost(db, workspaceId, id);
  if (!cur) throw new PublishError("Post not found.", "not-found");
  if (!roleHas(who.role, "post.publish") && !(cur.createdBy === who.id && roleHas(who.role, "project.write"))) throw new PublishError("Only the author or an owner or admin can cancel this post.", "forbidden");
  const p = await repo.cancelSocialPost(db, workspaceId, id, who.id);
  if (!p) throw new PublishError(`A post that is ${cur.status} cannot be cancelled.`, "conflict");
  if (p.jobId) await repo.cancelJob(db, workspaceId, p.jobId);
  return p;
}

/** Every publish job of a connection shares its quota and runs one at a time. */
function publishJobOptions(provider: string, integrationId: string, runAt: Date, idempotencyKey: string) {
  const rate = PUBLISH_RATE[provider as PublishProvider] ?? { limit: 10, periodMs: 3_600_000 };
  return { runAt, maxAttempts: 4, idempotencyKey, concurrencyKey: `publish:${integrationId}`, concurrencyLimit: 1, rateKey: `publish:${integrationId}`, rateLimit: rate.limit, ratePeriodMs: rate.periodMs };
}

export class PublishRetry extends Error {
  constructor(message: string, readonly retryAfterMs: number | null) { super(message); }
}

export interface PublishContext { secretKey: string }

/** Job `social.publish`. Publishes only through claimPostForPublishing's approval gate. */
export async function publishPost(db: Db, job: { workspaceId: string; payload: unknown; attempts: number; maxAttempts: number }, ctx: PublishContext) {
  const { postId } = job.payload as { postId: string };
  const ws = job.workspaceId;
  const gate = await repo.claimPostForPublishing(db, ws, postId, APPROVER_ROLES);
  if (!gate.ok) {
    if (gate.reason === "not yet") {
      // Started early (clock skew or a manual retry): hand over to a job at the publish time rather than spend attempts waiting.
      const next = await repo.enqueueJob(db, ws, repo.PUBLISH_JOB, job.payload, publishJobOptions(gate.provider!, gate.integrationId ?? "", gate.publishAt!, `social-publish:${postId}:${gate.publishAt!.getTime()}`));
      await repo.setPostJob(db, ws, postId, next.id);
      return { published: false, reason: "not yet", nextJobId: next.id };
    }
    if (gate.reason === "no approval") await repo.notify(db, ws, { kind: "action", severity: "high", title: "A post was not published: no valid approval", link: `/app/publish/${postId}` });
    return { published: false, reason: gate.reason };
  }
  const post = gate.post;
  const fail = async (error: string, retry: boolean, retryAfterMs: number | null = null) => {
    const last = job.attempts >= job.maxAttempts;
    await repo.finishPublishing(db, ws, postId, { ok: false, retry: retry && !last, error });
    if (retry && !last) throw new PublishRetry(error, retryAfterMs);
    await repo.notify(db, ws, { kind: "action", severity: "high", title: "A post could not be published", body: error.slice(0, 300), link: `/app/publish/${postId}` });
    return { published: false, error };
  };
  const conn = (await repo.listIntegrations(db, ws)).find((r) => r.id === post.integrationId);
  if (!conn || conn.status !== "connected") return fail(`The ${post.provider} connection is ${conn ? (conn.status === "error" ? "failing" : conn.status === "revoked" ? "removed" : "turned off") : "removed"}; nothing was published.`, false);
  const token = await repo.integrationSecret(db, ws, conn.id, ctx.secretKey).catch(() => null);
  if (!token) return fail("The stored token is missing; nothing was published.", false);
  if (!(await repo.consumeBudget(db, ws, "publish_posts", 1))) return fail("The publish_posts budget is used up or not set (Policies); nothing was published.", false);
  try {
    const s = mastodonSettings(conn.config);
    const r = await mastodonPost(s, token, { text: post.text, visibility: post.visibility as never, language: post.language, idempotencyKey: `sitesense-${post.id}` });
    await repo.finishPublishing(db, ws, postId, { ok: true, externalId: r.id, externalUrl: r.url });
    await repo.recordIntegrationUse(db, ws, conn.id, { ok: true });
    return { published: true, externalId: r.id, url: r.url };
  } catch (e) {
    await repo.consumeBudget(db, ws, "publish_posts", -1);
    const m = e instanceof MastodonError ? e : new MastodonError((e as Error).message, null, "network");
    if (m.kind === "auth") await repo.setIntegrationStatus(db, ws, conn.id, "error", m.message);
    else await repo.recordIntegrationUse(db, ws, conn.id, { ok: false, error: m.message });
    return fail(m.message, !m.permanent, m.retryAfterMs);
  }
}
