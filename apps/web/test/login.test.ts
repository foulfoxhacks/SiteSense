/**
 * Sign-in through the web app's Better Auth route (app/api/auth/[...all]/route.ts): its rate limits live
 * in the database and so hold across web replicas; the session it issues is what getSession() reads;
 * /setup creates only the first administrator. (Before cycle 34 these limits were tested on the
 * login server action, which Better Auth's endpoint replaced; the limits and assertions are the same.)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as repo from "@sitesense/database";
import { freshDb, seedWorkspace } from "../../../tests/helpers";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({
  headers: async () => requestHeaders,
  cookies: async () => ({ set: () => undefined, get: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { to }); } }));

process.env.SITESENSE_PUBLIC_URL = "http://localhost:3000";
process.env.SITESENSE_SECRET_KEY ??= "test-secret-key-test-secret-key-0123456789";
const g = globalThis as unknown as { __sitesenseDb?: Promise<repo.DbHandle>; __sitesenseAuth?: unknown };
let h: repo.DbHandle;
const route = await import("@/app/api/auth/[...all]/route");
const { getSession } = await import("@/lib/auth");
const { setup } = await import("@/app/login/actions");

async function attempt(email: string, password: string, forwardedFor: string) {
  const res = await route.POST(new Request("http://localhost:3000/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": forwardedFor },
    body: JSON.stringify({ email, password }),
  }));
  return { status: res.status, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "), body: await res.json().catch(() => null) };
}

beforeAll(async () => {
  h = await freshDb();
  g.__sitesenseDb = Promise.resolve(h);
  g.__sitesenseAuth = undefined;
});
afterAll(async () => {
  g.__sitesenseDb = undefined;
  g.__sitesenseAuth = undefined;
  await h.close();
});

describe("setup", () => {
  it("creates the first administrator once, then refuses", async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ email: "first@example.test", password: "first admin password", confirm: "first admin password", name: "First", org: "Org", workspace: "Main" })) fd.set(k, v);
    await expect(setup(undefined, fd)).rejects.toMatchObject({ to: "/login?setup=1" });
    expect(await repo.userCount(h.db)).toBe(1);
    expect(await setup(undefined, fd)).toEqual({ error: "Setup is already complete. Sign in instead." });
    expect(await repo.userCount(h.db)).toBe(1);
  });
});

describe("sign-in through the route", () => {
  it("issues a session that getSession() reads, with the workspace and role", async () => {
    const s = await seedWorkspace(h, "session@example.test");
    const r = await attempt(s.user.email, "correct horse battery", "203.0.113.30");
    expect(r.status).toBe(200);
    requestHeaders = new Headers({ cookie: r.cookie });
    expect(await getSession()).toMatchObject({ user: { id: s.user.id, email: s.user.email }, workspace: { id: s.workspace.id }, role: "owner" });
    requestHeaders = new Headers();
    expect(await getSession()).toBeNull();
    // A disabled user's session is refused even if a row were left behind.
    requestHeaders = new Headers({ cookie: (await attempt(s.user.email, "correct horse battery", "203.0.113.31")).cookie });
    await h.db.update(repo.schema.users).set({ disabled: true }).where((await import("drizzle-orm")).eq(repo.schema.users.id, s.user.id));
    expect(await getSession()).toBeNull();
  });

  it("allows 8 attempts per address and email, then refuses even the right password", async () => {
    const s = await seedWorkspace(h, "limited@example.test");
    for (let i = 0; i < 8; i++) expect((await attempt(s.user.email, "wrong password", "203.0.113.1")).status).toBe(401);
    const blocked = await attempt(s.user.email, "correct horse battery", "203.0.113.1");
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toMatch(/Too many attempts/);
    // Another address may still sign in.
    expect((await attempt(s.user.email, "correct horse battery", "203.0.113.2")).status).toBe(200);
  });

  it("caps attempts per email across addresses, so forged addresses do not help", async () => {
    await seedWorkspace(h, "target@example.test");
    for (let i = 0; i < 30; i++) expect((await attempt("target@example.test", "guess", `198.51.100.${i}`)).status).toBe(401);
    expect((await attempt("Target@Example.test", "guess", "198.51.100.200")).status).toBe(429);
  });
});
