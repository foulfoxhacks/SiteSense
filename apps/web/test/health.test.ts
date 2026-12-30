/** /api/health reveals details only to the recovery supervisor and signed-in users (audit, low-severity item). */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import * as repo from "@sitesense/database";
import { freshDb } from "../../../tests/helpers";

let signedIn = false;
vi.mock("@/lib/auth", () => ({ getSession: async () => (signedIn ? { user: { id: "u" } } : null) }));

const g = globalThis as unknown as { __sitesenseDb?: Promise<repo.DbHandle> };
let h: repo.DbHandle;
const KEY = "health-test-secret-key-0123456789abcdef";
const health = await import("@/app/api/health/route");
const { healthProbeToken, HEALTH_TOKEN_HEADER } = await import("@/lib/health");

beforeAll(async () => {
  h = await freshDb();
  g.__sitesenseDb = Promise.resolve(h);
  process.env.SITESENSE_SECRET_KEY = KEY;
});
afterAll(async () => {
  g.__sitesenseDb = undefined;
  await h.close();
});

const get = (headers: Record<string, string> = {}) => health.GET(new Request("http://sitesense.test/api/health", { headers }));

describe("/api/health", () => {
  it("answers anyone with only { ok } and the status code", async () => {
    signedIn = false;
    const res = await get({ "x-forwarded-for": "203.0.113.9", host: "127.0.0.1:3000" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await get({ [HEALTH_TOKEN_HEADER]: "forged" })).status).toBe(200);
    expect(await (await get({ [HEALTH_TOKEN_HEADER]: "forged" })).json()).toEqual({ ok: true });
  });

  it("gives details to the recovery supervisor's token and to signed-in users", async () => {
    signedIn = false;
    const probe = await (await get({ [HEALTH_TOKEN_HEADER]: healthProbeToken(KEY) })).json();
    expect(probe).toMatchObject({ ok: true, checks: { database: { ok: true, driver: "pglite" } } });
    signedIn = true;
    expect(await (await get()).json()).toMatchObject({ ok: true, checks: { database: { ok: true } } });
    signedIn = false;
  });

  it("the supervisor computes the same token as the web app", () => {
    expect(healthProbeToken(KEY)).toBe(createHmac("sha256", KEY).update("sitesense-health-probe").digest("base64url"));
    const index = readFileSync(new URL("../../recovery/src/index.ts", import.meta.url), "utf8");
    expect(index).toContain('createHmac("sha256", process.env.SITESENSE_SECRET_KEY!).update("sitesense-health-probe").digest("base64url")');
    expect(index).toContain('"x-sitesense-health-token"');
  });
});
