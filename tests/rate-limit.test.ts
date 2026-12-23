/**
 * Shared rate limits in the database. On PostgreSQL the "replicas" are two independent connection
 * pools, the way two web processes would connect; PGlite allows only one connection, so there both
 * replicas share the handle (the SQL is the same).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { freshDb, secondConnection, TEST_PG_URL } from "./helpers";

let a: repo.DbHandle;
let b: repo.DbHandle;

beforeAll(async () => {
  a = await freshDb();
  b = TEST_PG_URL ? await secondConnection(a) : a;
});
afterAll(async () => {
  if (b !== a) await b.close();
  await a.close();
});

const uniq = () => `test:${Math.random().toString(36).slice(2)}`;

describe("shared rate limits", () => {
  it("count hits from two replicas against one limit", async () => {
    const k = uniq();
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await repo.rateLimitHit(i % 2 ? b.db : a.db, k, 4, 60_000));
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, false, false]);
    expect(results.map((r) => r.count)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(results[5]!.retryAfterSec).toBeGreaterThan(0);
    expect(results[5]!.retryAfterSec).toBeLessThanOrEqual(60);
  });

  it("lose no hits under concurrency", async () => {
    const k = uniq();
    const all = await Promise.all(Array.from({ length: 40 }, (_, i) => repo.rateLimitHit(i % 2 ? b.db : a.db, k, 15, 60_000)));
    expect(all.filter((r) => r.ok)).toHaveLength(15);
    expect(all.map((r) => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it("start a new window after the old one ends, and keep names apart", async () => {
    const k = uniq();
    expect((await repo.rateLimitHit(a.db, k, 1, 60_000)).ok).toBe(true);
    expect((await repo.rateLimitHit(b.db, k, 1, 60_000)).ok).toBe(false);
    expect((await repo.rateLimitHit(a.db, uniq(), 1, 60_000)).ok).toBe(true);
    await a.db.execute(sql`UPDATE rate_limits SET reset_at = now() - interval '1 second'`);
    expect(await repo.rateLimitHit(b.db, k, 1, 60_000)).toMatchObject({ ok: true, count: 1 });
  });

  it("report an exceeded limit without counting", async () => {
    const k = uniq();
    expect(await repo.rateLimitExceeded(a.db, k, 2)).toEqual({ exceeded: false, retryAfterSec: 0 });
    await repo.rateLimitHit(a.db, k, 2, 60_000);
    expect((await repo.rateLimitExceeded(b.db, k, 2)).exceeded).toBe(false);
    await repo.rateLimitHit(b.db, k, 2, 60_000);
    const r = await repo.rateLimitExceeded(a.db, k, 2);
    expect(r.exceeded).toBe(true);
    expect(r.retryAfterSec).toBeGreaterThan(0);
    expect((await repo.rateLimitHit(a.db, k, 2, 60_000)).count).toBe(3);
  });

  it("store only hashes of limit names, and prune ended windows", async () => {
    const name = `login:203.0.113.5:someone@example.test`;
    await repo.rateLimitHit(a.db, name, 5, 60_000);
    const keys = (await a.db.execute<{ key: string }>(sql`SELECT key FROM rate_limits`)).rows.map((r) => r.key);
    expect(keys.every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
    expect(keys.join()).not.toContain("example.test");
    const before = keys.length;
    await a.db.execute(sql`UPDATE rate_limits SET reset_at = now() - interval '2 minutes' WHERE key <> ${keys[0]!}`);
    expect(await repo.pruneRateLimits(b.db)).toBe(before - 1);
    expect((await a.db.execute(sql`SELECT count(*)::int n FROM rate_limits`)).rows[0]).toEqual({ n: 1 });
  });
});
