import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { freshDb, seedWorkspace, TEST_PG_URL } from "./helpers";

let h: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => { h = await freshDb(); });
afterAll(async () => { await h.close(); });

describe("migrations", () => {
  it("run on the configured driver", async () => {
    expect(h.driver).toBe(TEST_PG_URL ? "postgres" : "pglite");
    const v = await h.db.execute<{ v: string }>(sql`SELECT version() AS v`);
    expect(String(v.rows[0]?.v)).toMatch(/PostgreSQL/);
  });
  it("apply cleanly and are idempotent", async () => {
    expect(await repo.pendingMigrations(h.db)).toEqual([]);
    expect(await repo.migrate(h.db)).toEqual([]);
  });
});

describe("connection pool", () => {
  it.skipIf(!TEST_PG_URL)("survives the server closing an idle connection", async () => {
    // Fill the pool with idle connections, then have the server terminate them all.
    await Promise.all([1, 2, 3].map(() => h.db.execute(sql`SELECT pg_sleep(0.05)`)));
    const other = await repo.openDatabase(h.url);
    try {
      const killed = await other.db.execute<{ n: number }>(sql`SELECT count(pg_terminate_backend(pid))::int n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle'`);
      expect(killed.rows[0]!.n).toBeGreaterThan(0);
    } finally {
      await other.close();
    }
    await new Promise((r) => setTimeout(r, 200)); // the "error" events arrive now; unhandled, they would crash this process
    const v = await h.db.execute<{ one: number }>(sql`SELECT 1 AS one`);
    expect(v.rows[0]).toEqual({ one: 1 });
  });
});

describe("authentication", () => {
  // Sessions moved to Better Auth in cycle 34: issuing and ending them is covered over HTTP in tests/auth.test.ts.
  // Here: the stored credential (auth_accounts) and the repository functions that end sessions.
  it("authenticates against the stored credential and rejects bad credentials", async () => {
    const s = await seedWorkspace(h, "Auth@Example.test");
    expect(s.user.email).toBe("auth@example.test");
    expect(await repo.authenticate(h.db, "auth@example.test", "correct horse battery")).toMatchObject({ id: s.user.id });
    expect(await repo.authenticate(h.db, "AUTH@example.test", "correct horse battery")).toMatchObject({ id: s.user.id });
    expect(await repo.authenticate(h.db, "auth@example.test", "wrong password")).toBeNull();
    expect(await repo.authenticate(h.db, "nobody@example.test", "whatever123")).toBeNull();
    const [acc] = await h.db.select().from(repo.schema.authAccounts).where(sql`${repo.schema.authAccounts.userId} = ${s.user.id}`);
    expect(acc).toMatchObject({ providerId: "credential", accountId: s.user.id });
    expect(acc!.password).toMatch(/^scrypt\$/);
    await repo.setUserDisabled(h.db, s.user.email, true);
    expect(await repo.authenticate(h.db, "auth@example.test", "correct horse battery")).toBeNull();
  });
  it("resets a password and signs out existing sessions", async () => {
    const s = await seedWorkspace(h, "reset@example.test");
    const expires = new Date(Date.now() + 3600_000);
    await h.db.insert(repo.schema.authSessions).values([{ userId: s.user.id, token: "t1", expiresAt: expires }, { userId: s.user.id, token: "t2", expiresAt: expires }]);
    expect(await repo.resetPassword(h.db, "RESET@example.test", "a brand new passphrase")).toBe(true);
    expect(await h.db.select().from(repo.schema.authSessions).where(sql`${repo.schema.authSessions.userId} = ${s.user.id}`)).toEqual([]);
    expect(await repo.authenticate(h.db, "reset@example.test", "correct horse battery")).toBeNull();
    expect(await repo.authenticate(h.db, "reset@example.test", "a brand new passphrase")).toMatchObject({ id: s.user.id });
    expect(await repo.resetPassword(h.db, "missing@example.test", "a brand new passphrase")).toBe(false);
    // A user without a password (invited, signs in with Google) gets one.
    const invited = await repo.addMember(h.db, { workspaceId: s.workspace.id, email: "nopw@example.test", role: "viewer" });
    expect(await repo.authenticate(h.db, "nopw@example.test", "first password 1")).toBeNull();
    expect(await repo.resetPassword(h.db, "nopw@example.test", "first password 1")).toBe(true);
    expect(await repo.authenticate(h.db, "nopw@example.test", "first password 1")).toMatchObject({ id: invited.user.id });
  });
  it("stores only hashes of API keys and honours revocation", async () => {
    const s = await seedWorkspace(h);
    const { key, record } = await repo.createApiKey(h.db, s.workspace.id, "ci", ["project.read"]);
    expect(JSON.stringify(record)).not.toContain(key);
    expect((await repo.verifyApiKey(h.db, key))?.workspaceId).toBe(s.workspace.id);
    await repo.revokeApiKey(h.db, s.workspace.id, record.id);
    expect(await repo.verifyApiKey(h.db, key)).toBeNull();
  });
});

describe("workspace isolation", () => {
  it("never returns or modifies another workspace's rows", async () => {
    const a = await seedWorkspace(h);
    const b = await seedWorkspace(h);
    const site = await repo.createWebsite(h.db, a.workspace.id, { projectId: a.project.id, url: "https://a.example/" });
    const crawl = await repo.createCrawl(h.db, a.workspace.id, site.id, site.url);
    expect(await repo.getWebsite(h.db, b.workspace.id, site.id)).toBeNull();
    expect(await repo.getCrawl(h.db, b.workspace.id, crawl.id)).toBeNull();
    expect(await repo.listWebsites(h.db, b.workspace.id)).toEqual([]);
    await expect(repo.createWebsite(h.db, b.workspace.id, { projectId: a.project.id, url: "https://x.example/" })).rejects.toThrow(/not found/);
    await repo.updateCrawl(h.db, b.workspace.id, crawl.id, { status: "failed" });
    expect((await repo.getCrawl(h.db, a.workspace.id, crawl.id))?.status).toBe("queued");
    expect(await repo.roleIn(h.db, a.user.id, b.workspace.id)).toBeNull();
  });
});

describe("job queue", () => {
  it("claims exclusively, retries with backoff, dead-letters after max attempts", async () => {
    const s = await seedWorkspace(h);
    const j = await repo.enqueueJob(h.db, s.workspace.id, "test.job", { n: 1 }, { maxAttempts: 2 });
    const c1 = await repo.claimJob(h.db, "w1", 60_000, ["test.job"]);
    expect(c1?.id).toBe(j.id);
    expect(await repo.claimJob(h.db, "w2", 60_000, ["test.job"])).toBeNull();
    expect(await repo.failJob(h.db, j.id, "w1", "boom")).toBe("retry");
    // Backoff: not claimable immediately.
    expect(await repo.claimJob(h.db, "w2", 60_000, ["test.job"])).toBeNull();
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) });
    const c2 = await repo.claimJob(h.db, "w2", 60_000, ["test.job"]);
    expect(c2?.attempts).toBe(2);
    expect(await repo.failJob(h.db, j.id, "w2", "boom again")).toBe("dead");
  });
  it("reclaims a job whose worker crashed (lease expired)", async () => {
    const s = await seedWorkspace(h);
    const j = await repo.enqueueJob(h.db, s.workspace.id, "crash.job", {});
    await repo.claimJob(h.db, "crashed-worker", 1, ["crash.job"]);
    await new Promise((r) => setTimeout(r, 20));
    expect((await repo.queueStats(h.db)).expiredLeases).toBeGreaterThan(0);
    const again = await repo.claimJob(h.db, "healthy-worker", 60_000, ["crash.job"]);
    expect(again?.id).toBe(j.id);
  });
});

describe("budgets", () => {
  it("consumes atomically and refuses to exceed limits", async () => {
    const s = await seedWorkspace(h);
    await repo.setBudgetLimit(h.db, s.workspace.id, "crawl_pages", 10);
    expect(await repo.consumeBudget(h.db, s.workspace.id, "crawl_pages", 7)).toBe(true);
    expect(await repo.consumeBudget(h.db, s.workspace.id, "crawl_pages", 7)).toBe(false);
    expect((await repo.budgetsFor(h.db, s.workspace.id)).find((b) => b.kind === "crawl_pages")?.used).toBe(7);
  });
});

describe("backup and restore", () => {
  it("round-trips every table and refuses non-empty targets", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const src = await (await import("./helpers")).freshDb();
    const s = await seedWorkspace(src);
    const site = await repo.createWebsite(src.db, s.workspace.id, { projectId: s.project.id, url: "https://b.example/" });
    await repo.createCrawl(src.db, s.workspace.id, site.id, site.url);
    const file = join(mkdtempSync(join(tmpdir(), "ss-")), "b.jsonl.gz");
    const b = await repo.backupDatabase(src.db, file);
    expect(b.rows).toBeGreaterThan(8);
    const dst = await (await import("./helpers")).freshDb();
    expect((await repo.restoreDatabase(dst.db, file)).rows).toBe(b.rows);
    expect((await repo.listWebsites(dst.db, s.workspace.id))[0]?.url).toBe("https://b.example/");
    expect(await repo.authenticate(dst.db, s.user.email, "correct horse battery")).not.toBeNull();
    await expect(repo.restoreDatabase(dst.db, file)).rejects.toThrow(/not empty/);
    expect((await repo.restoreDatabase(dst.db, file, true)).rows).toBe(b.rows);
    await src.close();
    await dst.close();
  });

  it("restores the whole file even when the transaction starts slowly", async () => {
    // Regression: lines read before the transaction began were dropped, so a slow BEGIN
    // (seen on PostgreSQL 16 in CI) restored nothing or waited forever.
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { freshDb } = await import("./helpers");
    const src = await freshDb();
    const s = await seedWorkspace(src);
    const file = join(mkdtempSync(join(tmpdir(), "ss-")), "b.jsonl.gz");
    const b = await repo.backupDatabase(src.db, file);
    const dst = await freshDb();
    const slowBegin = new Proxy(dst.db, {
      get(target, prop, recv) {
        if (prop === "transaction") return async (fn: never) => { await new Promise((r) => setTimeout(r, 300)); return target.transaction(fn); };
        return Reflect.get(target, prop, recv);
      },
    });
    expect((await repo.restoreDatabase(slowBegin, file)).rows).toBe(b.rows);
    expect(await repo.authenticate(dst.db, s.user.email, "correct horse battery")).not.toBeNull();
    await expect(repo.restoreDatabase(dst.db, join(tmpdir(), "does-not-exist.jsonl.gz"), true)).rejects.toThrow(/ENOENT/);
    await src.close();
    await dst.close();
    // Two databases are created and migrated; under the parallel PostgreSQL run that alone can take
    // several seconds, so this uses the suite's default timeout rather than a tighter one.
  }, 30_000);
});
