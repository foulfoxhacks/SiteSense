/**
 * Developer and community growth: the GitHub provider (observed repository readings) and the Discord
 * and Telegram notification providers, all against local mocks of the documented APIs. Nothing here
 * talks to GitHub, Discord or Telegram.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import {
  checkHealth, configureChatForTests, githubGet, GithubError, configureGithubForTests, connectProvider, getProvider, githubRepoStats, parseDiscordWebhook, revokeConnection, setConnectionEnabled,
  type ProviderContext,
} from "@sitesense/integrations";
import { composeChat, propose, runOnce, tick } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "./helpers";
import { startGithubMock, type GithubMock } from "./fixtures/github-mock";
import { DISCORD_ID, DISCORD_TOKEN, startChatMock, TELEGRAM_CHAT, TELEGRAM_TOKEN, type ChatMock } from "./fixtures/chat-mock";

const KEY = "growth-test-secret-key-0123456789abcdef012345";
const DISCORD_URL = `https://discord.com/api/webhooks/${DISCORD_ID}/${DISCORD_TOKEN}`;
let h: repo.DbHandle;
let gh: GithubMock;
let chat: ChatMock;
const prevKey = process.env.SITESENSE_SECRET_KEY;

beforeAll(async () => {
  process.env.SITESENSE_SECRET_KEY = KEY;
  h = await freshDb();
  gh = await startGithubMock();
  chat = await startChatMock();
  configureGithubForTests({ base: gh.origin });
  configureChatForTests({ endpoints: { discord: `${chat.origin}/discord`, telegram: `${chat.origin}/telegram` } });
  gh.repos.set("acme/widgets", { full_name: "acme/widgets", stargazers_count: 120, forks_count: 9, subscribers_count: 7, open_issues_count: 5, opened: 4, closed: 3,
    releases: [{ tag_name: "v1.1.0-rc1", name: null, published_at: "2026-12-20T00:00:00Z", prerelease: true }, { tag_name: "v1.0.0", name: "First", published_at: "2026-12-01T00:00:00Z" }, { tag_name: "v2-draft", name: null, published_at: "2026-12-21T00:00:00Z", draft: true }] });
  gh.repos.set("acme/docs", { full_name: "acme/docs", stargazers_count: 3, forks_count: 0, subscribers_count: 1, open_issues_count: 0, opened: 0, closed: 0, releases: [] });
});
afterAll(async () => {
  configureGithubForTests(null);
  configureChatForTests(null);
  if (prevKey === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = prevKey;
  await gh.close(); await chat.close(); await h.close();
});
afterEach(() => { gh.script.length = 0; gh.log.length = 0; chat.script.length = 0; chat.posts.length = 0; chat.log.length = 0; });

type Seeded = Awaited<ReturnType<typeof seedWorkspace>>;
const ctxFor = (s: Seeded): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: KEY });
const owner = (id: string) => ({ kind: "user" as const, id, role: "owner" as const });
const drain = async () => {
  for (let i = 0; i < 6; i++) {
    while (await runOnce(h.db, "growth-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.status, "queued"));
  }
};
const integration = async (s: Seeded, id: string) => (await repo.listIntegrations(h.db, s.workspace.id)).find((r) => r.id === id)!;

describe("GitHub provider", () => {
  async function connected(repos = "acme/widgets\nhttps://github.com/acme/docs") {
    const s = await seedWorkspace(h);
    const r = await connectProvider(ctxFor(s), "github", { token: gh.token, repos });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    await repo.setBudgetLimit(h.db, s.workspace.id, "api_calls", 10_000);
    return { s, id: r.connection.id };
  }

  it("validates input and keeps the token encrypted", async () => {
    expect(getProvider("github")?.kind).toBe("available");
    const s = await seedWorkspace(h);
    const bad = await connectProvider(ctxFor(s), "github", { token: "ghp_short", repos: "not a repo" });
    expect(bad).toMatchObject({ ok: false, errors: { token: expect.any(String), repos: expect.stringMatching(/owner\/name/) } });
    const many = await connectProvider(ctxFor(s), "github", { token: gh.token, repos: Array.from({ length: 11 }, (_, i) => `a/r${i}`).join(" ") });
    expect(many).toMatchObject({ ok: false, errors: { repos: expect.stringMatching(/At most 10/) } });
    const { s: s2, id } = await connected();
    const row = await integration(s2, id);
    expect(row.config).toEqual({ repos: ["acme/widgets", "acme/docs"] });
    const [raw] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, id));
    expect(JSON.stringify(raw)).not.toContain(gh.token);
    expect(await repo.integrationSecret(h.db, s2.workspace.id, id, KEY)).toBe(gh.token);
  });

  it("reads documented fields with the 2026-03-10 API version, skipping drafts and preferring stable releases", async () => {
    const st = await githubRepoStats(gh.token, "acme/widgets", 7, new Date("2026-12-23T12:00:00Z"));
    expect(st).toEqual({ repo: "acme/widgets", stars: 120, forks: 9, watchers: 7, openIssuesAndPrs: 5, releases: 2, releasesCapped: false,
      latestRelease: { tag: "v1.0.0", name: "First", publishedAt: "2026-12-01T00:00:00Z" }, issuesOpened: 4, issuesClosed: 3, periodDays: 7, requests: 4 });
    expect(gh.log.every((l) => l.headers["x-github-api-version"] === "2026-03-10" && l.headers.accept === "application/vnd.github+json")).toBe(true);
    const searches = gh.log.filter((l) => l.path === "/search/issues").map((l) => decodeURIComponent(l.query));
    expect(searches).toEqual(["?per_page=1&q=repo:acme/widgets is:issue created:>=2026-12-16", "?per_page=1&q=repo:acme/widgets is:issue closed:>=2026-12-16"]);
  });

  it("health uses the free rate_limit check and reports unreadable repositories and rejected tokens", async () => {
    const { s, id } = await connected();
    expect(await checkHealth(ctxFor(s), "github", id)).toMatchObject({ ok: true, state: "healthy", detail: expect.stringMatching(/4990 of 5000/) });
    expect(gh.log[0]!.path).toBe("/rate_limit");
    const { s: s2, id: id2 } = await connected("acme/widgets acme/missing");
    expect(await checkHealth(ctxFor(s2), "github", id2)).toMatchObject({ ok: false, state: "failing", detail: expect.stringMatching(/cannot read acme\/missing/) });
    gh.script.push({ status: 401, body: { message: "Bad credentials" } });
    expect(await checkHealth(ctxFor(s), "github", id)).toMatchObject({ ok: false, state: "failing", detail: expect.stringMatching(/did not accept the token/) });
  });

  it("collects one observed reading per repository through the Execution Fabric, and tick schedules it daily", async () => {
    const { s, id } = await connected();
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "github.collect", input: { connectionId: id }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    const done = (await repo.getAction(h.db, s.workspace.id, a.id))!;
    expect(done.status).toBe("succeeded");
    const w = await repo.listGithubSnapshots(h.db, s.workspace.id, "acme/widgets");
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ stars: 120, forks: 9, watchers: 7, openIssuesAndPrs: 5, releases: 2, issuesOpened: 4, issuesClosed: 3, integrationId: id });
    expect((await repo.githubObservedRepos(h.db, s.workspace.id)).map((r) => [r.repo, r.readings])).toEqual([["acme/docs", 1], ["acme/widgets", 1]]);
    expect((await repo.budgetsFor(h.db, s.workspace.id)).find((b) => b.kind === "api_calls")!.used).toBe(8);
    // Read recently, so the scheduler does not propose another collection.
    const collects = async () => (await repo.listActions(h.db, s.workspace.id)).filter((x) => x.actionType === "github.collect").length;
    expect(await collects()).toBe(1);
    await tick(h.db);
    expect(await collects()).toBe(1);
    // A day later the stars changed; a scheduled collection adds a second reading (stars over time).
    gh.repos.get("acme/widgets")!.stargazers_count = 125;
    await h.db.update(repo.schema.githubRepoSnapshots).set({ observedAt: new Date(Date.now() - 86_400_000) }).where(eq(repo.schema.githubRepoSnapshots.workspaceId, s.workspace.id));
    await tick(h.db);
    await drain();
    expect((await repo.listGithubSnapshots(h.db, s.workspace.id, "acme/widgets")).map((x) => x.stars)).toEqual([125, 120]);
  });

  it("a rate-limit answer is retried no earlier than GitHub's wait, and continues where it stopped", async () => {
    const { s, id } = await connected();
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "github.collect", input: { connectionId: id }, trigger: "user", principal: owner(s.user.id) });
    // First repository succeeds (4 requests), then a secondary rate limit with retry-after 120 s.
    gh.script.push({ status: 200, body: { full_name: "acme/widgets", stargazers_count: 1, forks_count: 0, subscribers_count: 0, open_issues_count: 0 } }, { status: 200, body: [] }, { status: 200, body: { total_count: 0 } }, { status: 200, body: { total_count: 0 } });
    gh.script.push({ status: 403, body: { message: "You have exceeded a secondary rate limit" }, headers: { "retry-after": "120" } });
    while (await runOnce(h.db, "growth-worker", 60_000));
    const [job] = await h.db.select().from(repo.schema.jobs).where(and(eq(repo.schema.jobs.workspaceId, s.workspace.id), eq(repo.schema.jobs.type, "action.execute")));
    expect(job!.status).toBe("queued");
    expect(job!.runAt.getTime() - Date.now()).toBeGreaterThan(100_000);
    await drain();
    expect((await repo.getAction(h.db, s.workspace.id, a.id))!.status).toBe("succeeded");
    expect((await repo.listGithubSnapshots(h.db, s.workspace.id, "acme/widgets"))).toHaveLength(1);
    expect((await repo.listGithubSnapshots(h.db, s.workspace.id, "acme/docs"))).toHaveLength(1);
  });

  it("a 403 with retry-after is a rate limit whatever its message; a plain 403 means this repository is not readable", async () => {
    gh.script.push({ status: 403, body: { message: "Forbidden" }, headers: { "retry-after": "90" } });
    const e = await githubGet(gh.token, "/repos/acme/widgets").catch((x) => x);
    expect(e).toBeInstanceOf(GithubError);
    expect(e).toMatchObject({ kind: "rate-limited", retryAfterMs: 90_000 });
    gh.script.push({ status: 403, body: { message: "Resource not accessible by personal access token" } });
    expect(await githubGet(gh.token, "/repos/acme/widgets").catch((x) => x)).toMatchObject({ kind: "not-found", status: 403 });
  });

  it("a rejected token marks the connection as failing; revoke erases it and isolation holds", async () => {
    const { s, id } = await connected();
    gh.script.push(...Array.from({ length: 5 }, () => ({ status: 401, body: { message: "Bad credentials" } })));
    await propose(h.db, { workspaceId: s.workspace.id, operation: "github.collect", input: { connectionId: id }, trigger: "user", principal: owner(s.user.id) });
    await drain();
    expect((await integration(s, id)).status).toBe("error");
    const other = await seedWorkspace(h);
    await expect(checkHealth(ctxFor(other), "github", id)).rejects.toThrow(/not found/);
    await expect(revokeConnection(ctxFor(other), "github", id)).rejects.toThrow(/not found/);
    await revokeConnection(ctxFor(s), "github", id);
    expect(await repo.integrationSecret(h.db, s.workspace.id, id, KEY)).toBeNull();
  });
});

describe("Discord and Telegram notifications", () => {
  async function both(events: string[] = ["notification.*"]) {
    const s = await seedWorkspace(h);
    const d = await connectProvider(ctxFor(s), "discord", { webhookUrl: DISCORD_URL, events });
    const t = await connectProvider(ctxFor(s), "telegram", { botToken: TELEGRAM_TOKEN, chatId: TELEGRAM_CHAT, events });
    if (!d.ok || !t.ok) throw new Error("connect");
    return { s, discord: d.connection.id, telegram: t.connection.id };
  }
  const deliveries = (s: Seeded) => h.db.select().from(repo.schema.chatDeliveries).where(eq(repo.schema.chatDeliveries.workspaceId, s.workspace.id));

  it("validates input and stores the webhook URL and bot token encrypted", async () => {
    const s = await seedWorkspace(h);
    expect(await connectProvider(ctxFor(s), "discord", { webhookUrl: "https://evil.example/api/webhooks/1/2", events: [] })).toMatchObject({ ok: false, errors: { webhookUrl: expect.any(String), events: expect.any(String) } });
    expect(await connectProvider(ctxFor(s), "discord", { webhookUrl: `http://discord.com/api/webhooks/${DISCORD_ID}/${DISCORD_TOKEN}`, events: ["notification.*"] })).toMatchObject({ ok: false });
    expect(parseDiscordWebhook(`https://canary.discord.com/api/v10/webhooks/${DISCORD_ID}/${DISCORD_TOKEN}`)).toEqual({ id: DISCORD_ID, token: DISCORD_TOKEN });
    expect(await connectProvider(ctxFor(s), "telegram", { botToken: "nope", chatId: "my chat", events: ["notification.*"] })).toMatchObject({ ok: false, errors: { botToken: expect.any(String), chatId: expect.any(String) } });
    const { s: s2, discord, telegram } = await both();
    const rows = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.workspaceId, s2.workspace.id));
    expect(JSON.stringify(rows)).not.toContain(DISCORD_TOKEN);
    expect(JSON.stringify(rows)).not.toContain(TELEGRAM_TOKEN.split(":")[1]);
    expect((await integration(s2, discord)).config).toEqual({ events: ["notification.*"], webhookId: DISCORD_ID });
    expect((await integration(s2, telegram)).config).toEqual({ events: ["notification.*"], chatId: TELEGRAM_CHAT, botId: "123456789" });
  });

  it("health checks read without posting", async () => {
    const { s, discord, telegram } = await both();
    expect(await checkHealth(ctxFor(s), "discord", discord)).toMatchObject({ ok: true, detail: expect.stringMatching(/"SiteSense alerts".*Nothing was posted/) });
    expect(await checkHealth(ctxFor(s), "telegram", telegram)).toMatchObject({ ok: true, detail: expect.stringMatching(/@sitesense_test_bot can see supergroup "Alerts"/) });
    expect(chat.posts).toEqual([]);
    expect(chat.log.map((l) => `${l.method} ${l.path.replace(/bot[^/]+/, "bot*")}`)).toEqual([`GET /discord/webhooks/${DISCORD_ID}/${DISCORD_TOKEN}`, "POST /telegram/bot*/getMe", "POST /telegram/bot*/getChat"]);
    const s2 = await seedWorkspace(h);
    const wrong = await connectProvider(ctxFor(s2), "telegram", { botToken: TELEGRAM_TOKEN, chatId: "-100999", events: ["notification.*"] });
    if (!wrong.ok) throw new Error("connect");
    expect(await checkHealth(ctxFor(s2), "telegram", wrong.connection.id)).toMatchObject({ ok: false, state: "failing", detail: expect.stringMatching(/add the bot to it/) });
  });

  it("posts subscribed notifications to both, as plain text with mentions switched off", async () => {
    const { s } = await both(["notification.rank"]);
    await repo.notify(h.db, s.workspace.id, { kind: "rank", severity: "medium", title: "Position drop for widgets", body: "@everyone From 3 to 9", link: "/app/rankings" });
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "high", title: "Not subscribed" });
    await drain();
    expect(chat.posts.map((p) => p.service).sort()).toEqual(["discord", "telegram"]);
    const d = chat.posts.find((p) => p.service === "discord")!.body;
    expect(d).toEqual({ content: "SiteSense: Position drop for widgets\n@everyone From 3 to 9\nSeverity: medium\nIn SiteSense: /app/rankings", username: "SiteSense", allowed_mentions: { parse: [] } });
    const t = chat.posts.find((p) => p.service === "telegram")!.body;
    expect(t).toEqual({ chat_id: TELEGRAM_CHAT, text: d.content, link_preview_options: { is_disabled: true } });
    expect(t.parse_mode).toBeUndefined();
    expect((await deliveries(s)).map((x) => x.status)).toEqual(["succeeded", "succeeded"]);
    expect(composeChat({ event: "notification.x", occurredAt: "", data: { title: "T", link: "/a" } }, "https://ss.example/")).toBe("SiteSense: T\nhttps://ss.example/a");
  });

  it("long messages are cut to each service's limit", async () => {
    const { s } = await both();
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Long", body: "x".repeat(5000) });
    await drain();
    expect(chat.posts.find((p) => p.service === "discord")!.body.content).toHaveLength(2000);
    expect(chat.posts.find((p) => p.service === "telegram")!.body.text).toHaveLength(4096);
  });

  it("429 is retried no earlier than the service's retry_after; a rejected webhook is not retried and marks the connection as failing", async () => {
    const { s, discord, telegram } = await both();
    await setConnectionEnabled(ctxFor(s), "telegram", telegram, false);
    chat.script.push({ status: 429, body: { message: "You are being rate limited.", retry_after: 42.5, global: false }, headers: { "retry-after": "43" } });
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Rate limited" });
    while (await runOnce(h.db, "growth-worker", 60_000));
    const [job] = await h.db.select().from(repo.schema.jobs).where(and(eq(repo.schema.jobs.workspaceId, s.workspace.id), eq(repo.schema.jobs.type, repo.CHAT_JOB)));
    expect(job!.status).toBe("queued");
    expect(job!.runAt.getTime() - Date.now()).toBeGreaterThan(40_000);
    await drain();
    expect(chat.posts).toHaveLength(1);
    // The webhook was deleted in Discord: 404, recorded once, connection failing, nothing more sent.
    chat.script.push({ status: 404, body: { message: "Unknown Webhook", code: 10015 } });
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Gone" });
    await drain();
    const gone = (await deliveries(s)).find((x) => x.status === "failed")!;
    expect(gone).toMatchObject({ attempts: 1, httpStatus: 404, error: expect.stringMatching(/Unknown Webhook/) });
    expect((await integration(s, discord)).status).toBe("error");
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "After" });
    await drain();
    expect(chat.log.filter((l) => l.method === "POST")).toHaveLength(3);
    // A passing check turns it back on.
    expect(await checkHealth(ctxFor(s), "discord", discord)).toMatchObject({ ok: true });
    expect((await integration(s, discord)).status).toBe("connected");
  });

  it("Telegram flood control (429 retry_after) is retried; a removed bot is not", async () => {
    const { s, discord } = await both();
    await setConnectionEnabled(ctxFor(s), "discord", discord, false);
    chat.script.push({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } } });
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Flood" });
    while (await runOnce(h.db, "growth-worker", 60_000));
    const [job] = await h.db.select().from(repo.schema.jobs).where(and(eq(repo.schema.jobs.workspaceId, s.workspace.id), eq(repo.schema.jobs.type, repo.CHAT_JOB)));
    expect(job!.runAt.getTime() - Date.now()).toBeGreaterThan(28_000);
    await drain();
    expect(chat.posts.map((p) => p.service)).toEqual(["telegram"]);
    chat.script.push({ status: 403, body: { ok: false, error_code: 403, description: "Forbidden: bot was kicked from the supergroup chat" } });
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Kicked" });
    await drain();
    expect((await deliveries(s)).filter((x) => x.status === "failed")).toMatchObject([{ attempts: 1, httpStatus: 403 }]);
  });

  it("disabled and removed connections get nothing; removal erases the secret; workspaces are isolated", async () => {
    const { s, discord, telegram } = await both();
    const other = await seedWorkspace(h);
    await repo.notify(h.db, other.workspace.id, { kind: "action", severity: "info", title: "Other workspace" });
    await setConnectionEnabled(ctxFor(s), "discord", discord, false);
    await revokeConnection(ctxFor(s), "telegram", telegram);
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Nobody" });
    await drain();
    expect(chat.posts).toEqual([]);
    expect(await deliveries(s)).toEqual([]);
    expect(await repo.integrationSecret(h.db, s.workspace.id, telegram, KEY)).toBeNull();
    await expect(setConnectionEnabled(ctxFor(other), "discord", discord, true)).rejects.toThrow(/not found/);
  });

  it("a connection whose stored credential is gone fails at once and is marked failing", async () => {
    const { s, discord, telegram } = await both();
    await setConnectionEnabled(ctxFor(s), "telegram", telegram, false);
    await h.db.update(repo.schema.integrations).set({ credentialEnvelope: null }).where(eq(repo.schema.integrations.id, discord));
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "No credential" });
    await drain();
    expect(chat.log).toEqual([]);
    expect(await deliveries(s)).toMatchObject([{ status: "failed", attempts: 1, error: expect.stringMatching(/credential is missing/) }]);
    expect((await integration(s, discord)).status).toBe("error");
  });

  it("a test message goes only to the chosen connection", async () => {
    const { s, telegram } = await both();
    await repo.queueChatDeliveries(h.db, s.workspace.id, "chat.test", {}, telegram);
    await drain();
    expect(chat.posts).toEqual([{ service: "telegram", body: expect.objectContaining({ text: "SiteSense: test message\nIf you can read this, SiteSense notifications reach this channel." }) }]);
  });
});
