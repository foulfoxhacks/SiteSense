/** The sign-in action's rate limits, which live in the database and so hold across web replicas. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as repo from "@sitesense/database";
import { freshDb, seedWorkspace } from "../../../tests/helpers";

let forwardedFor = "203.0.113.1";
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": forwardedFor }),
  cookies: async () => ({ set: () => undefined, get: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { to }); } }));

const g = globalThis as unknown as { __sitesenseDb?: Promise<repo.DbHandle> };
let h: repo.DbHandle;
const { login } = await import("@/app/login/actions");

const attempt = (email: string, password: string) => {
  const fd = new FormData();
  fd.set("email", email);
  fd.set("password", password);
  return login(undefined, fd).catch((e: Error & { to?: string }) => ({ redirectedTo: e.to }));
};

beforeAll(async () => {
  h = await freshDb();
  g.__sitesenseDb = Promise.resolve(h);
});
afterAll(async () => {
  g.__sitesenseDb = undefined;
  await h.close();
});

describe("sign-in limits", () => {
  it("allow 8 attempts per address and email, then refuse even the right password", async () => {
    const s = await seedWorkspace(h, "limited@example.test");
    forwardedFor = "203.0.113.1";
    for (let i = 0; i < 8; i++) expect(await attempt(s.user.email, "wrong password")).toEqual({ error: "Email or password is incorrect." });
    expect(await attempt(s.user.email, "correct horse battery")).toEqual({ error: expect.stringMatching(/Too many sign-in attempts/) });
    // Another address may still sign in.
    forwardedFor = "203.0.113.2";
    expect(await attempt(s.user.email, "correct horse battery")).toEqual({ redirectedTo: "/app" });
  });

  it("cap attempts per email across addresses, so forged addresses do not help", async () => {
    await seedWorkspace(h, "target@example.test");
    for (let i = 0; i < 30; i++) {
      forwardedFor = `198.51.100.${i}`;
      expect(await attempt("target@example.test", "guess")).toEqual({ error: "Email or password is incorrect." });
    }
    forwardedFor = "198.51.100.200";
    expect(await attempt("Target@Example.test", "guess")).toEqual({ error: expect.stringMatching(/Too many sign-in attempts/) });
  });
});
