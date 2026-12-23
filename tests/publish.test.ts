/**
 * PublishPilot: drafts, review, approval by owners/admins, scheduled publish jobs with an approval gate,
 * cancel, audit, quotas; and the Mastodon provider against a local mock. Nothing here talks to a real
 * Mastodon instance.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { checkHealth, connectProvider, mastodonLength, mastodonOrigin, revokeConnection, setConnectionEnabled, type ProviderContext } from "@sitesense/integrations";
import { approvePost, cancelPost, createPost, editPost, PublishError, rejectPost, runOnce, submitPost, type Person } from "@sitesense/autopilot";
import { principalHas, roleHas } from "@sitesense/policies";
import { freshDb, seedWorkspace } from "./helpers";
import { MASTODON_TOKEN, startMastodonMock, type MastodonMock } from "./fixtures/mastodon-mock";

const KEY = "publish-test-secret-key-0123456789abcdef0123456";
let h: repo.DbHandle;
let m: MastodonMock;
const prevKey = process.env.SITESENSE_SECRET_KEY;

beforeAll(async () => {
  process.env.SITESENSE_SECRET_KEY = KEY;
  h = await freshDb();
  m = await startMastodonMock();
});
afterAll(async () => {
  if (prevKey === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = prevKey;
  await m.close(); await h.close();
});
afterEach(() => { m.script.length = 0; m.log.length = 0; m.statuses.length = 0; m.maxCharacters = 500; });

type Seeded = Awaited<ReturnType<typeof seedWorkspace>>;
const ctxFor = (s: Seeded): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: KEY });
const drain = async () => {
  for (let i = 0; i < 6; i++) {
    while (await runOnce(h.db, "publish-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.status, "queued"));
  }
};
async function member(s: Seeded, role: Person["role"]): Promise<Person> {
  const [u] = await h.db.insert(repo.schema.users).values({ email: `${role}-${Math.random().toString(36).slice(2)}@example.test`, name: `The ${role}`, passwordHash: "x" }).returning();
  await h.db.insert(repo.schema.memberships).values({ workspaceId: s.workspace.id, userId: u!.id, role });
  return { id: u!.id, role, name: u!.name };
}
async function setup(budget = 10) {
  const s = await seedWorkspace(h);
  const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
  const editor = await member(s, "editor");
  const r = await connectProvider(ctxFor(s), "mastodon", { instance: m.origin, token: MASTODON_TOKEN, allowPrivateNetwork: true });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  await repo.setBudgetLimit(h.db, s.workspace.id, "publish_posts", budget);
  return { s, owner, editor, conn: r.connection.id, ws: s.workspace.id };
}
const statusOf = async (ws: string, id: string) => (await repo.getSocialPost(h.db, ws, id))!.status;

describe("Mastodon provider", () => {
  it("validates the instance and token, reads the account and limits, and keeps the token encrypted", async () => {
    const s = await seedWorkspace(h);
    expect(() => mastodonOrigin("http://social.example", false)).toThrow(/https/);
    expect(() => mastodonOrigin("https://social.example/@me", false)).toThrow(/only the instance/);
    expect(mastodonOrigin("social.example", false)).toBe("https://social.example");
    expect(await connectProvider(ctxFor(s), "mastodon", { instance: "127.0.0.1", token: MASTODON_TOKEN })).toMatchObject({ ok: false, errors: { instance: expect.stringMatching(/not allowed/) } });
    expect(await connectProvider(ctxFor(s), "mastodon", { instance: m.origin, token: "WRONGtoken_0123456789abcdef", allowPrivateNetwork: true })).toMatchObject({ ok: false, errors: { token: expect.stringMatching(/did not accept/) } });
    m.maxCharacters = 1000;
    const r = await connectProvider(ctxFor(s), "mastodon", { instance: m.origin, token: MASTODON_TOKEN, allowPrivateNetwork: true });
    if (!r.ok) throw new Error("connect");
    const [row] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, r.connection.id));
    expect(row!.config).toMatchObject({ instance: m.origin, acct: "sitesense", maxCharacters: 1000, charactersPerUrl: 23 });
    expect(JSON.stringify(row)).not.toContain(MASTODON_TOKEN);
    expect(m.log.every((l) => l.method === "GET")).toBe(true);
  });

  it("never follows a redirect with the token", async () => {
    const s = await seedWorkspace(h);
    m.script.push({ status: 302, headers: { location: `${m.origin}/elsewhere` } });
    expect(await connectProvider(ctxFor(s), "mastodon", { instance: m.origin, token: MASTODON_TOKEN, allowPrivateNetwork: true })).toMatchObject({ ok: false, errors: { instance: expect.stringMatching(/redirect/) } });
    expect(m.log.map((l) => l.path)).toEqual(["/api/v1/accounts/verify_credentials"]);
  });

  it("health reads without posting and marks a rejected token", async () => {
    const { s, conn } = await setup();
    expect(await checkHealth(ctxFor(s), "mastodon", conn)).toMatchObject({ ok: true, detail: expect.stringMatching(/@sitesense.*Nothing was posted/) });
    m.script.push({ status: 401, body: { error: "The access token is invalid" } });
    expect(await checkHealth(ctxFor(s), "mastodon", conn)).toMatchObject({ ok: false, state: "failing" });
    expect(m.statuses).toHaveLength(0);
    expect(m.log.some((l) => l.method === "POST")).toBe(false);
  });

  it("counts length as Mastodon does: links count 23 characters", () => {
    expect(mastodonLength("hello https://example.com/a/very/long/path/that/is/long and more")).toBe(6 + 23 + 9);
    expect(mastodonLength("ééé")).toBe(3);
  });
});

describe("PublishPilot workflow", () => {
  it("only owners and admins, signed in, can approve; API keys and agents never can", () => {
    expect(roleHas("owner", "post.publish")).toBe(true);
    expect(roleHas("admin", "post.publish")).toBe(true);
    expect(roleHas("editor", "post.publish")).toBe(false);
    expect(principalHas({ kind: "api_key", id: "k", scopes: ["post.publish"] }, "post.publish")).toBe(false);
    expect(principalHas({ kind: "agent", id: "a", agentType: "x" }, "post.publish")).toBe(false);
  });

  it("draft → review → approval → scheduled job → published, with the full audit trail", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await createPost(h.db, ws, editor, { integrationId: conn, text: "Our new guide is out", visibility: "unlisted", language: "en" });
    expect(p.status).toBe("draft");
    await drain();
    expect(m.statuses).toHaveLength(0);
    await expect(approvePost(h.db, ws, owner, p.id, p.contentHash, new Date())).rejects.toThrow(/no longer in review/);
    const sub = await submitPost(h.db, ws, editor, p.id);
    await expect(approvePost(h.db, ws, editor, p.id, sub.contentHash, new Date())).rejects.toMatchObject({ code: "forbidden" });
    await drain();
    expect(m.statuses).toHaveLength(0);
    const ok = await approvePost(h.db, ws, owner, p.id, sub.contentHash, new Date());
    expect(ok.post.status).toBe("scheduled");
    await drain();
    const done = (await repo.getSocialPost(h.db, ws, p.id))!;
    expect(done).toMatchObject({ status: "published", externalId: m.statuses[0]!.id, externalUrl: `https://social.test/@sitesense/${m.statuses[0]!.id}` });
    expect(m.statuses).toEqual([{ id: expect.any(String), status: "Our new guide is out", visibility: "unlisted", language: "en", idempotencyKey: `sitesense-${p.id}` }]);
    expect((await repo.postAuditTrail(h.db, ws, p.id)).map((e) => e.action)).toEqual(["social.post.create", "social.post.submit", "social.post.approve", "social.post.published"]);
    const [appr] = await repo.listPostApprovals(h.db, ws, p.id);
    expect(appr).toMatchObject({ approvedBy: owner.id, role: "owner", contentHash: sub.contentHash });
    expect((await repo.budgetsFor(h.db, ws)).find((b) => b.kind === "publish_posts")!.used).toBe(1);
  });

  it("an approval covers exactly the reviewed content: an edit in between is refused, and an edit sends the post back to draft", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Version one", visibility: "public" })).id);
    const seen = p.contentHash;
    const edited = await editPost(h.db, ws, editor, p.id, { text: "Version two", visibility: "public" });
    expect(edited.status).toBe("draft");
    await submitPost(h.db, ws, editor, p.id);
    await expect(approvePost(h.db, ws, owner, p.id, seen, new Date())).rejects.toThrow(/changed/);
    expect(await repo.listPostApprovals(h.db, ws, p.id)).toEqual([]);
    const ok = await approvePost(h.db, ws, owner, p.id, edited.contentHash, new Date());
    await expect(editPost(h.db, ws, editor, p.id, { text: "Sneaky", visibility: "public" })).rejects.toThrow(/cannot be edited/);
    expect(ok.post.text).toBe("Version two");
    await drain();
    expect(m.statuses.map((x) => x.status)).toEqual(["Version two"]);
  });

  it("the publish job refuses a post whose content no longer matches any approval", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Approved text", visibility: "public" })).id);
    await approvePost(h.db, ws, owner, p.id, p.contentHash, new Date());
    // Someone changes the row directly (or a bug does): the gate must still hold.
    await h.db.update(repo.schema.socialPosts).set({ text: "Tampered", contentHash: "0".repeat(64) }).where(eq(repo.schema.socialPosts.id, p.id));
    await drain();
    expect(m.statuses).toEqual([]);
    expect(await repo.getSocialPost(h.db, ws, p.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/No valid approval/) });
    expect((await repo.postAuditTrail(h.db, ws, p.id)).map((e) => e.action)).toContain("social.post.refused");
  });

  it("the gate also requires the approver to still be an owner or admin", async () => {
    const { s, ws, editor, conn } = await setup();
    const admin = await member(s, "admin");
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Later", visibility: "public" })).id);
    await approvePost(h.db, ws, admin, p.id, p.contentHash, new Date());
    await h.db.update(repo.schema.memberships).set({ role: "editor" }).where(and(eq(repo.schema.memberships.workspaceId, ws), eq(repo.schema.memberships.userId, admin.id)));
    await drain();
    expect(m.statuses).toEqual([]);
    expect(await statusOf(ws, p.id)).toBe("failed");
  });

  it("waits for its publish time, and can be cancelled until then", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Tomorrow", visibility: "public" })).id);
    const at = new Date(Date.now() + 86_400_000);
    const ok = await approvePost(h.db, ws, owner, p.id, p.contentHash, at);
    expect((await repo.getJob(h.db, ws, ok.jobId))!.runAt.getTime()).toBe(at.getTime());
    while (await runOnce(h.db, "publish-worker", 60_000));
    expect(m.statuses).toEqual([]);
    const other = await member((await seedWorkspace(h)), "editor");
    await expect(cancelPost(h.db, ws, { ...other }, p.id)).rejects.toMatchObject({ code: "forbidden" });
    await cancelPost(h.db, ws, editor, p.id);
    expect((await repo.getJob(h.db, ws, ok.jobId))!.status).toBe("cancelled");
    await drain();
    expect(m.statuses).toEqual([]);
    expect(await statusOf(ws, p.id)).toBe("cancelled");
    await expect(cancelPost(h.db, ws, owner, p.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("a job that runs before the publish time hands over to a new job at that time instead of using up its attempts", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Early", visibility: "public" })).id);
    const at = new Date(Date.now() + 3_600_000);
    const ok = await approvePost(h.db, ws, owner, p.id, p.contentHash, at);
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.id, ok.jobId));
    while (await runOnce(h.db, "publish-worker", 60_000));
    expect(m.statuses).toEqual([]);
    const post = (await repo.getSocialPost(h.db, ws, p.id))!;
    expect(post.status).toBe("scheduled");
    expect(post.jobId).not.toBe(ok.jobId);
    const next = (await repo.getJob(h.db, ws, post.jobId!))!;
    expect(next).toMatchObject({ status: "queued", attempts: 0 });
    expect(next.runAt.getTime()).toBe(at.getTime());
    await cancelPost(h.db, ws, owner, p.id);
    expect((await repo.getJob(h.db, ws, post.jobId!))!.status).toBe("cancelled");
  });

  it("a cancel that loses the race to the job changes nothing; a job that finds the post cancelled does nothing", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Race", visibility: "public" })).id);
    await approvePost(h.db, ws, owner, p.id, p.contentHash, new Date());
    await repo.cancelSocialPost(h.db, ws, p.id, owner.id); // cancelled in the database, job still queued
    await drain();
    expect(m.statuses).toEqual([]);
    expect(await statusOf(ws, p.id)).toBe("cancelled");
  });

  it("nothing publishes while the publish_posts budget is 0 (the default)", async () => {
    const { ws, owner, editor, conn } = await setup(0);
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "No budget", visibility: "public" })).id);
    await approvePost(h.db, ws, owner, p.id, p.contentHash, new Date());
    await drain();
    expect(m.statuses).toEqual([]);
    expect(await repo.getSocialPost(h.db, ws, p.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/publish_posts budget/) });
  });

  it("rate limits and server errors are retried with the same idempotency key, so the post appears once", async () => {
    const { ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Once only", visibility: "public" })).id);
    m.script.push({ status: 429, body: { error: "Too many requests" }, headers: { "x-ratelimit-reset": new Date(Date.now() + 120_000).toISOString() } });
    const ok = await approvePost(h.db, ws, owner, p.id, p.contentHash, new Date());
    while (await runOnce(h.db, "publish-worker", 60_000));
    const job = (await repo.getJob(h.db, ws, ok.jobId))!;
    expect(job.status).toBe("queued");
    expect(job.runAt.getTime() - Date.now()).toBeGreaterThan(100_000);
    expect(await statusOf(ws, p.id)).toBe("scheduled");
    // The first real attempt reaches the instance, but the answer is lost (502): the retry must not post twice.
    m.script.push({ status: 502, body: { error: "Bad gateway" } });
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.id, ok.jobId));
    while (await runOnce(h.db, "publish-worker", 60_000));
    await drain();
    expect(await statusOf(ws, p.id)).toBe("published");
    expect(m.statuses).toHaveLength(1);
    const posts = m.log.filter((l) => l.method === "POST");
    expect(posts.length).toBe(3);
    expect((await repo.budgetsFor(h.db, ws)).find((b) => b.kind === "publish_posts")!.used).toBe(1);
  });

  it("a refused post (422) or token (401) fails at once; a 401 marks the connection as failing", async () => {
    const { s, ws, owner, editor, conn } = await setup();
    const a = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Refused", visibility: "public" })).id);
    m.script.push({ status: 422, body: { error: "Validation failed: Text character limit of 500 exceeded" } });
    await approvePost(h.db, ws, owner, a.id, a.contentHash, new Date());
    await drain();
    expect(await repo.getSocialPost(h.db, ws, a.id)).toMatchObject({ status: "failed", attempts: 1, error: expect.stringMatching(/422/) });
    const b = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Bad token", visibility: "public" })).id);
    m.script.push({ status: 401, body: { error: "The access token is invalid" } });
    await approvePost(h.db, ws, owner, b.id, b.contentHash, new Date());
    await drain();
    expect(await statusOf(ws, b.id)).toBe("failed");
    expect((await repo.listIntegrations(h.db, s.workspace.id, "mastodon"))[0]!.status).toBe("error");
    expect((await repo.budgetsFor(h.db, ws)).find((x) => x.kind === "publish_posts")!.used).toBe(0);
    expect(m.statuses).toEqual([]);
  });

  it("a turned-off or removed connection publishes nothing; removal erases the token", async () => {
    const { s, ws, owner, editor, conn } = await setup();
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Off", visibility: "public" })).id);
    await approvePost(h.db, ws, owner, p.id, p.contentHash, new Date());
    await setConnectionEnabled(ctxFor(s), "mastodon", conn, false);
    await drain();
    expect(await repo.getSocialPost(h.db, ws, p.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/turned off/) });
    await revokeConnection(ctxFor(s), "mastodon", conn);
    expect(await repo.integrationSecret(h.db, ws, conn, KEY)).toBeNull();
    expect(m.statuses).toEqual([]);
  });

  it("checks length against the instance limit, rejects with a note, and isolates workspaces", async () => {
    const { ws, owner, editor, conn } = await setup();
    await expect(createPost(h.db, ws, editor, { integrationId: conn, text: "x".repeat(501), visibility: "public" })).rejects.toThrow(/500 characters; the post has 501/);
    await expect(createPost(h.db, ws, editor, { integrationId: conn, text: "ok", visibility: "direct" })).rejects.toThrow(/who can see/);
    const p = await submitPost(h.db, ws, editor, (await createPost(h.db, ws, editor, { integrationId: conn, text: "Meh", visibility: "public" })).id);
    const r = await rejectPost(h.db, ws, owner, p.id, "Wrong tone");
    expect(r).toMatchObject({ status: "rejected", reviewNote: "Wrong tone", reviewedBy: owner.id });
    const other = await seedWorkspace(h);
    const outsider: Person = { id: other.user.id, role: "owner", name: "Other" };
    await expect(createPost(h.db, other.workspace.id, outsider, { integrationId: conn, text: "Using their account", visibility: "public" })).rejects.toBeInstanceOf(PublishError);
    await expect(approvePost(h.db, other.workspace.id, outsider, p.id, p.contentHash, new Date())).rejects.toMatchObject({ code: "not-found" });
    expect(await repo.getSocialPost(h.db, other.workspace.id, p.id)).toBeNull();
  });
});
