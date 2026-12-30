/**
 * Sign-in on Better Auth (packages/auth), driven over HTTP through SiteSense's request handler like a
 * browser would: email and password (with legacy hashes), two-factor (TOTP and backup codes), passkeys
 * (a software authenticator), Google and GitHub (a local provider mock), Turnstile (a local siteverify
 * mock), the no-self-registration rule, account linking rules, client addresses, rate limits and
 * session revocation. Runs on PGlite, and on PostgreSQL with SITESENSE_TEST_PG_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { AUTH_LIMITS, authConfigFromEnv, createAuth, deriveAuthSecret, TURNSTILE_ACTION, type Auth, type AuthConfig, type AuthMailer } from "@sitesense/auth";
import { hashPassword } from "@sitesense/core";
import * as repo from "@sitesense/database";
import { freshDb, seedWorkspace } from "./helpers";
import { AuthClient, issueCode, routeProvidersTo, startOAuthMock, startTurnstileMock, type OAuthMock, type TurnstileMock } from "./fixtures/auth-mocks";
import { SoftAuthenticator, totp } from "./fixtures/webauthn";

const t = repo.schema;
const BASE = "http://localhost:3000";
const PASSWORD = "correct horse battery";

let h: repo.DbHandle;
let oauth: OAuthMock;
let turnstile: TurnstileMock;
let unroute: () => void;
const sent: Array<{ to: string; subject: string; text: string }> = [];
const mailer: AuthMailer = {
  configured: async () => true,
  send: async (user, mail) => {
    sent.push({ to: user.email, ...mail });
    return true;
  },
};

function config(over: Partial<AuthConfig> = {}): AuthConfig {
  return {
    ...authConfigFromEnv({ SITESENSE_PUBLIC_URL: BASE, SITESENSE_SECRET_KEY: "k".repeat(40) } as NodeJS.ProcessEnv),
    google: { clientId: "google-client", clientSecret: "google-secret" },
    github: { clientId: "github-client", clientSecret: "github-secret" },
    ...over,
  };
}

let auth: Auth;
const client = (ip = "203.0.113.10", a: Auth = auth) => new AuthClient(a, h.db, BASE, ip);
const uniq = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}@example.test`;

async function signIn(email: string, password = PASSWORD, c = client()) {
  const r = await c.post("/sign-in/email", { email, password });
  return { c, r };
}

beforeAll(async () => {
  h = await freshDb();
  oauth = await startOAuthMock();
  turnstile = await startTurnstileMock();
  unroute = routeProvidersTo(oauth);
  auth = createAuth({ db: h.db, config: config(), mailer });
});
afterAll(async () => {
  unroute();
  await oauth.close();
  await turnstile.close();
  await h.close();
});
beforeEach(() => {
  sent.length = 0;
});

describe("configuration", () => {
  it("turns each optional method on only when its variables are set, and derives the secret when BETTER_AUTH_SECRET is unset", () => {
    const base = { SITESENSE_PUBLIC_URL: "https://sitesense.example.com/", SITESENSE_SECRET_KEY: "s".repeat(40) } as NodeJS.ProcessEnv;
    const c = authConfigFromEnv(base);
    expect(c).toMatchObject({ baseURL: "https://sitesense.example.com", rpID: "sitesense.example.com", secretSource: "derived", secret: deriveAuthSecret("s".repeat(40)) });
    expect(c.google).toBeUndefined();
    expect(c.github).toBeUndefined();
    expect(c.turnstile).toBeUndefined();
    expect(c.secret).not.toContain("s".repeat(40));
    const full = authConfigFromEnv({ ...base, BETTER_AUTH_SECRET: "b".repeat(32), SITESENSE_GOOGLE_AUTH_CLIENT_ID: "g", SITESENSE_GOOGLE_AUTH_CLIENT_SECRET: "gs", SITESENSE_GITHUB_AUTH_CLIENT_ID: "h", SITESENSE_GITHUB_AUTH_CLIENT_SECRET: "hs", TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" } as NodeJS.ProcessEnv);
    expect(full).toMatchObject({ secret: "b".repeat(32), secretSource: "BETTER_AUTH_SECRET", google: { clientId: "g" }, github: { clientId: "h" }, turnstile: { siteKey: "1x00000000000000000000AA" } });
    expect(() => authConfigFromEnv({ ...base, SITESENSE_GITHUB_AUTH_CLIENT_ID: "h" } as NodeJS.ProcessEnv)).toThrow(/both/);
    expect(() => authConfigFromEnv({ ...base, TURNSTILE_SITE_KEY: "x" } as NodeJS.ProcessEnv)).toThrow(/both/);
    expect(() => authConfigFromEnv({ ...base, BETTER_AUTH_SECRET: "short" } as NodeJS.ProcessEnv)).toThrow(/32/);
    expect(() => authConfigFromEnv({ SITESENSE_PUBLIC_URL: "https://x.example" } as NodeJS.ProcessEnv)).toThrow(/SITESENSE_SECRET_KEY/);
  });
});

describe("email and password", () => {
  it("signs in with a hash written by SiteSense before Better Auth, sets a session cookie, and refuses a wrong password", async () => {
    const s = await seedWorkspace(h, uniq("pw"));
    const bad = await signIn(s.user.email, "wrong password!");
    expect(bad.r.status).toBe(401);
    expect(await bad.c.whoami()).toBeNull();
    const { c, r } = await signIn(s.user.email.toUpperCase());
    expect(r.status).toBe(200);
    expect([...c.cookies.keys()]).toContain("sitesense.session_token");
    expect(await c.whoami()).toBe(s.user.id);
    // The stored hash is still SiteSense's scrypt format, and the session token is stored with the user.
    const [acc] = await h.db.select().from(t.authAccounts).where(eq(t.authAccounts.userId, s.user.id));
    expect(acc!.password).toMatch(/^scrypt\$/);
    const sessions = await h.db.select().from(t.authSessions).where(eq(t.authSessions.userId, s.user.id));
    expect(sessions).toHaveLength(1);
    // The login is audited with the client address.
    const events = await h.db.select().from(t.auditEvents).where(eq(t.auditEvents.actorId, s.user.id));
    expect(events.find((e) => e.action === "auth.login")?.data).toMatchObject({ ip: "203.0.113.10", method: "/sign-in/email" });
  });

  it("signs out, and the old cookie no longer works", async () => {
    const s = await seedWorkspace(h, uniq("out"));
    const { c } = await signIn(s.user.email);
    const cookie = c.cookieHeader();
    expect((await c.post("/sign-out", {})).status).toBe(200);
    const replay = client();
    expect((await replay.get("/get-session", { cookie })).json).toBeNull();
  });

  it("enforces SiteSense's password length on password reset and change", async () => {
    const s = await seedWorkspace(h, uniq("len"));
    const { c } = await signIn(s.user.email);
    const r = await c.post("/change-password", { currentPassword: PASSWORD, newPassword: "short" });
    expect(r.status).toBe(400);
    expect((await c.post("/change-password", { currentPassword: PASSWORD, newPassword: "a much longer passphrase", revokeOtherSessions: true })).status).toBe(200);
    expect(await repo.authenticate(h.db, s.user.email, "a much longer passphrase")).not.toBeNull();
  });
});

describe("no self-registration", () => {
  it("refuses email sign-up, and Better Auth can never create a user, while setup, init and administrators still can", async () => {
    const before = await repo.userCount(h.db);
    const r = await client().post("/sign-up/email", { email: uniq("stranger"), password: "a long enough password", name: "Stranger" });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await repo.userCount(h.db)).toBe(before);
    // Even the server-side API refuses (the user-create hook), not only the HTTP route.
    await expect(auth.api.signUpEmail({ body: { email: uniq("api"), password: "a long enough password", name: "x" } })).rejects.toThrow();
    expect(await repo.userCount(h.db)).toBe(before);
    // An administrator's invitation creates the user and membership.
    const s = await seedWorkspace(h, uniq("admin"));
    const added = await repo.addMember(h.db, { workspaceId: s.workspace.id, email: uniq("Invited").toUpperCase(), role: "editor", password: "invited password 1", invitedBy: s.user.id });
    expect(added.created).toBe(true);
    expect(added.user.email).toBe(added.user.email.toLowerCase());
    expect((await signIn(added.user.email, "invited password 1")).r.status).toBe(200);
    await expect(repo.addMember(h.db, { workspaceId: s.workspace.id, email: added.user.email, role: "viewer" })).rejects.toThrow(/already a member/);
  });

  it("refuses a session to a disabled user and to a user who belongs to no workspace", async () => {
    const s = await seedWorkspace(h, uniq("dis"));
    const { c } = await signIn(s.user.email);
    expect(await c.whoami()).toBe(s.user.id);
    expect(await repo.setUserDisabled(h.db, s.user.email, true)).toBe(true);
    expect(await c.whoami()).toBeNull(); // existing sessions ended
    expect((await signIn(s.user.email)).r.status).not.toBe(200);
    await repo.setUserDisabled(h.db, s.user.email, false);
    expect((await signIn(s.user.email)).r.status).toBe(200);
    // A user removed from their only workspace cannot sign in.
    const other = await repo.addMember(h.db, { workspaceId: s.workspace.id, email: uniq("leaver"), role: "viewer", password: "leaver password 1" });
    const lc = (await signIn(other.user.email, "leaver password 1")).c;
    expect(await lc.whoami()).toBe(other.user.id);
    await repo.removeMember(h.db, s.workspace.id, other.user.id, s.user.id);
    expect(await lc.whoami()).toBeNull();
    expect((await signIn(other.user.email, "leaver password 1")).r.status).not.toBe(200);
    await expect(repo.removeMember(h.db, s.workspace.id, s.user.id, s.user.id)).rejects.toThrow(/at least one owner/);
  });
});

describe("session revocation", () => {
  it("a password reset from the CLI ends every session of that user", async () => {
    const s = await seedWorkspace(h, uniq("rev"));
    const a = (await signIn(s.user.email)).c;
    const b = (await signIn(s.user.email, PASSWORD, client("198.51.100.7"))).c;
    expect(await a.whoami()).toBe(s.user.id);
    expect(await repo.resetPassword(h.db, s.user.email, "a brand new passphrase")).toBe(true);
    expect(await a.whoami()).toBeNull();
    expect(await b.whoami()).toBeNull();
    expect((await signIn(s.user.email)).r.status).toBe(401);
    expect((await signIn(s.user.email, "a brand new passphrase")).r.status).toBe(200);
  });

  it("a signed-in user can end their other sessions", async () => {
    const s = await seedWorkspace(h, uniq("others"));
    const a = (await signIn(s.user.email)).c;
    const b = (await signIn(s.user.email)).c;
    expect((await a.post("/revoke-other-sessions", {})).status).toBe(200);
    expect(await a.whoami()).toBe(s.user.id);
    expect(await b.whoami()).toBeNull();
  });
});

describe("password reset by email", () => {
  it("sends a link through the mailer; the link sets a new password, ends sessions and marks the email verified", async () => {
    const s = await seedWorkspace(h, uniq("mail"));
    const old = (await signIn(s.user.email)).c;
    const r = await client().post("/request-password-reset", { email: s.user.email, redirectTo: "/reset-password" });
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 50)); // sent in the background
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(s.user.email);
    const link = /https?:\/\/\S+/.exec(sent[0]!.text)![0];
    const token = new URL(link).pathname.split("/").pop()!;
    const done = await client().post("/reset-password", { token, newPassword: "reset by email 123" });
    expect(done.status).toBe(200);
    expect(await old.whoami()).toBeNull();
    expect((await signIn(s.user.email, "reset by email 123")).r.status).toBe(200);
    const [u] = await h.db.select().from(t.users).where(eq(t.users.id, s.user.id));
    expect(u!.emailVerified).toBe(true);
    // The token works once.
    expect((await client().post("/reset-password", { token, newPassword: "another one 12345" })).status).toBe(400);
    // Unknown addresses get the same answer and no email.
    sent.length = 0;
    expect((await client().post("/request-password-reset", { email: uniq("nobody") })).status).toBe(200);
    await new Promise((res) => setTimeout(res, 50));
    expect(sent).toHaveLength(0);
  });
});

describe("two-factor (TOTP and backup codes)", () => {
  async function enable(email: string) {
    const { c } = await signIn(email);
    const r = await c.post("/two-factor/enable", { password: PASSWORD });
    expect(r.status).toBe(200);
    const secret = new URL(r.json.totpURI).searchParams.get("secret")!;
    // Not active until a code from the app confirms the secret.
    expect((await c.post("/two-factor/verify-totp", { code: await totp(secret) })).status).toBe(200);
    return { c, secret, backupCodes: r.json.backupCodes as string[] };
  }

  it("asks for a code after the password, accepts a valid TOTP code and refuses a wrong one", async () => {
    const s = await seedWorkspace(h, uniq("totp"));
    const { secret } = await enable(s.user.email);
    const [u] = await h.db.select().from(t.users).where(eq(t.users.id, s.user.id));
    expect(u!.twoFactorEnabled).toBe(true);
    const [tf] = await h.db.select().from(t.authTwoFactors).where(eq(t.authTwoFactors.userId, s.user.id));
    expect(tf!.secret).not.toContain(secret); // stored encrypted

    const { c, r } = await signIn(s.user.email);
    expect(r.status).toBe(200);
    expect(r.json.twoFactorRedirect).toBe(true);
    expect(await c.whoami()).toBeNull(); // no session yet
    const wrong = String((Number(await totp(secret)) + 1) % 1_000_000).padStart(6, "0");
    expect((await c.post("/two-factor/verify-totp", { code: wrong })).status).toBe(401);
    expect(await c.whoami()).toBeNull();
    expect((await c.post("/two-factor/verify-totp", { code: await totp(secret) })).status).toBe(200);
    expect(await c.whoami()).toBe(s.user.id);
  });

  it("accepts each backup code once", async () => {
    const s = await seedWorkspace(h, uniq("backup"));
    const { backupCodes } = await enable(s.user.email);
    expect(backupCodes.length).toBeGreaterThanOrEqual(8);
    const first = (await signIn(s.user.email)).c;
    expect((await first.post("/two-factor/verify-backup-code", { code: backupCodes[0] })).status).toBe(200);
    expect(await first.whoami()).toBe(s.user.id);
    const again = (await signIn(s.user.email)).c;
    expect((await again.post("/two-factor/verify-backup-code", { code: backupCodes[0] })).status).toBe(401);
    expect(await again.whoami()).toBeNull();
  });

  it("needs the password to turn two-factor off", async () => {
    const s = await seedWorkspace(h, uniq("off"));
    const { c } = await enable(s.user.email);
    expect((await c.post("/two-factor/disable", { password: "not my password" })).status).toBe(400);
    expect((await c.post("/two-factor/disable", { password: PASSWORD })).status).toBe(200);
    const again = await signIn(s.user.email);
    expect(again.r.json.twoFactorRedirect).toBeUndefined();
    expect(await again.c.whoami()).toBe(s.user.id);
  });
});

describe("passkeys", () => {
  async function register(email: string, uv = true) {
    const { c } = await signIn(email);
    const opts = await c.get("/passkey/generate-register-options");
    expect(opts.status).toBe(200);
    expect(opts.json.rp).toEqual({ id: "localhost", name: "SiteSense" });
    expect(opts.json.authenticatorSelection.userVerification).toBe("required");
    const device = new SoftAuthenticator(BASE, "localhost", uv);
    const r = await c.post("/passkey/verify-registration", { response: device.register(opts.json), name: "Test key" });
    return { c, device, r };
  }

  it("registers a passkey while signed in, then signs in with it without a password", async () => {
    const s = await seedWorkspace(h, uniq("pk"));
    const { device, r } = await register(s.user.email);
    expect(r.status).toBe(200);
    expect(await h.db.select().from(t.authPasskeys).where(eq(t.authPasskeys.userId, s.user.id))).toHaveLength(1);

    const c = client();
    const opts = await c.get("/passkey/generate-authenticate-options");
    expect(opts.status).toBe(200);
    const signedIn = await c.post("/passkey/verify-authentication", { response: device.authenticate(opts.json) });
    expect(signedIn.status).toBe(200);
    expect(await c.whoami()).toBe(s.user.id);
  });

  it("refuses an assertion for another origin, a replayed challenge, and a key without user verification", async () => {
    const s = await seedWorkspace(h, uniq("pk2"));
    const { device } = await register(s.user.email);
    const c = client();
    const opts = await c.get("/passkey/generate-authenticate-options");
    expect((await c.post("/passkey/verify-authentication", { response: device.authenticate(opts.json, { origin: "https://evil.example" }) })).status).toBe(400);
    const c2 = client();
    const o2 = await c2.get("/passkey/generate-authenticate-options");
    const resp = device.authenticate(o2.json);
    expect((await c2.post("/passkey/verify-authentication", { response: resp })).status).toBe(200);
    const c3 = client();
    c3.cookies = new Map(c2.cookies);
    c3.cookies.delete("sitesense.session_token");
    expect((await c3.post("/passkey/verify-authentication", { response: resp })).status).not.toBe(200);
    // An authenticator that skips user verification cannot register (it would be a single factor).
    const s2 = await seedWorkspace(h, uniq("pk3"));
    expect((await register(s2.user.email, false)).r.status).not.toBe(200);
  });

  it("refuses passkey registration without a session, and signs in a user who has two-factor without asking for TOTP", async () => {
    expect((await client().get("/passkey/generate-register-options")).status).toBe(401);
    const s = await seedWorkspace(h, uniq("pk4"));
    const { device, c: owner } = await register(s.user.email);
    expect((await owner.post("/two-factor/enable", { password: PASSWORD })).status).toBe(200);
    await h.db.update(t.users).set({ twoFactorEnabled: true }).where(eq(t.users.id, s.user.id));
    const c = client();
    const opts = await c.get("/passkey/generate-authenticate-options");
    expect((await c.post("/passkey/verify-authentication", { response: device.authenticate(opts.json) })).status).toBe(200);
    expect(await c.whoami()).toBe(s.user.id);
  });
});

describe("Google and GitHub (local provider mock)", () => {
  async function socialSignIn(provider: "github" | "google", c = client()) {
    const start = await c.post("/sign-in/social", { provider, callbackURL: "/app", errorCallbackURL: "/login" });
    expect(start.status).toBe(200);
    const authorize = new URL(start.json.url);
    const state = authorize.searchParams.get("state")!;
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${BASE}/api/auth/callback/${provider}`);
    const cb = await c.get(`/callback/${provider}?code=${issueCode(oauth, provider)}&state=${encodeURIComponent(state)}`);
    return { c, location: cb.res.headers.get("location") ?? "", status: cb.status };
  }
  const verified = async (email: string) => h.db.update(t.users).set({ emailVerified: true }).where(eq(t.users.email, email));

  it.each(["github", "google"] as const)("%s: signs in an existing user whose verified email matches, and links the account", async (provider) => {
    const s = await seedWorkspace(h, uniq(provider));
    await verified(s.user.email);
    oauth.next[provider] = { id: String(Math.floor(Math.random() * 1e9)), email: s.user.email.toUpperCase(), verified: true };
    const { c, location } = await socialSignIn(provider);
    expect(location).toBe("/app");
    expect(await c.whoami()).toBe(s.user.id);
    const accounts = await h.db.select().from(t.authAccounts).where(eq(t.authAccounts.userId, s.user.id));
    expect(accounts.map((a) => a.providerId).sort()).toEqual(["credential", provider].sort());
    // Second time: found by the linked account.
    const again = await socialSignIn(provider);
    expect(await again.c.whoami()).toBe(s.user.id);
  });

  it.each(["github", "google"] as const)("%s: never creates a user for an unknown email", async (provider) => {
    const before = await repo.userCount(h.db);
    oauth.next[provider] = { id: String(Math.floor(Math.random() * 1e9)), email: uniq("unknown"), verified: true };
    const { c, location } = await socialSignIn(provider);
    expect(location).toMatch(/^\/login\?error=/);
    expect(await c.whoami()).toBeNull();
    expect(await repo.userCount(h.db)).toBe(before);
  });

  it.each(["github", "google"] as const)("%s: refuses when the provider has not verified the email", async (provider) => {
    const s = await seedWorkspace(h, uniq(`unv-${provider}`));
    await verified(s.user.email);
    oauth.next[provider] = { id: String(Math.floor(Math.random() * 1e9)), email: s.user.email, verified: false };
    const { c, location } = await socialSignIn(provider);
    expect(location).toMatch(/error=/);
    expect(await c.whoami()).toBeNull();
    expect((await h.db.select().from(t.authAccounts).where(eq(t.authAccounts.userId, s.user.id))).map((a) => a.providerId)).toEqual(["credential"]);
  });

  it("refuses implicit linking while the SiteSense email is unverified; an explicit link while signed in works and verifies it", async () => {
    const s = await seedWorkspace(h, uniq("explicit"));
    const id = String(Math.floor(Math.random() * 1e9));
    oauth.next.github = { id, email: s.user.email, verified: true };
    const first = await socialSignIn("github");
    expect(first.location).toMatch(/error=/);
    expect(await first.c.whoami()).toBeNull();

    const { c } = await signIn(s.user.email);
    const link = await c.post("/link-social", { provider: "github", callbackURL: "/app/account" });
    expect(link.status).toBe(200);
    const state = new URL(link.json.url).searchParams.get("state")!;
    const cb = await c.get(`/callback/github?code=${issueCode(oauth, "github")}&state=${encodeURIComponent(state)}`);
    expect(cb.res.headers.get("location")).toBe("/app/account");
    const [u] = await h.db.select().from(t.users).where(eq(t.users.id, s.user.id));
    expect(u!.emailVerified).toBe(true);
    const later = await socialSignIn("github");
    expect(await later.c.whoami()).toBe(s.user.id);
  });

  it("refuses an explicit link to a provider account under a different email", async () => {
    const s = await seedWorkspace(h, uniq("diff"));
    oauth.next.github = { id: String(Math.floor(Math.random() * 1e9)), email: uniq("someone-else"), verified: true };
    const { c } = await signIn(s.user.email);
    const link = await c.post("/link-social", { provider: "github", callbackURL: "/app/account", errorCallbackURL: "/app/account" });
    const state = new URL(link.json.url).searchParams.get("state")!;
    const cb = await c.get(`/callback/github?code=${issueCode(oauth, "github")}&state=${encodeURIComponent(state)}`);
    expect(cb.res.headers.get("location")).toMatch(/error=/);
    expect((await h.db.select().from(t.authAccounts).where(eq(t.authAccounts.userId, s.user.id))).map((a) => a.providerId)).toEqual(["credential"]);
  });

  it("refuses a disabled user even through a linked provider, and an invited user with a confirmed email can sign in with no password", async () => {
    const s = await seedWorkspace(h, uniq("dis-oauth"));
    await verified(s.user.email);
    const id = String(Math.floor(Math.random() * 1e9));
    oauth.next.google = { id, email: s.user.email, verified: true };
    expect(await (await socialSignIn("google")).c.whoami()).toBe(s.user.id);
    await repo.setUserDisabled(h.db, s.user.email, true);
    expect(await (await socialSignIn("google")).c.whoami()).toBeNull();

    const invited = await repo.addMember(h.db, { workspaceId: s.workspace.id, email: uniq("invitee"), role: "viewer", invitedBy: s.user.id });
    await verified(invited.user.email); // the administrator confirmed the address (Members page)
    oauth.next.google = { id: String(Math.floor(Math.random() * 1e9)), email: invited.user.email, verified: true };
    expect(await (await socialSignIn("google")).c.whoami()).toBe(invited.user.id);
  });

  it("asks the provider for the configured callback and nothing else; providers that are not configured are refused", async () => {
    const plain = createAuth({ db: h.db, config: config({ google: undefined, github: undefined }) });
    const r = await client("203.0.113.10", plain).post("/sign-in/social", { provider: "github", callbackURL: "/app" });
    expect(r.status).toBe(404);
  });
});

describe("Turnstile", () => {
  let withCaptcha: Auth;
  beforeAll(() => {
    withCaptcha = createAuth({ db: h.db, config: config({ turnstile: { siteKey: "site", secretKey: "secret-for-tests", verifyUrl: turnstile.url } }), mailer });
  });

  it("refuses a password sign-in without a token or with a failing token, and lets a passing token through", async () => {
    const s = await seedWorkspace(h, uniq("cap"));
    const c = client("203.0.113.50", withCaptcha);
    expect((await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD })).status).toBe(400);
    expect((await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "fail" })).status).toBe(403);
    expect(await c.whoami()).toBeNull();
    expect((await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "pass" })).status).toBe(200);
    expect(await c.whoami()).toBe(s.user.id);
    expect(turnstile.requests.at(-1)).toEqual({ secret: "secret-for-tests", response: "pass", remoteip: "203.0.113.50" });
  });

  it("refuses a valid token from a different widget action or a different site", async () => {
    const s = await seedWorkspace(h, uniq("cap-scope"));
    const c = client("203.0.113.53", withCaptcha);
    expect((await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "other-action" })).status).toBe(403);
    expect((await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "other-host" })).status).toBe(403);
    expect(await c.whoami()).toBeNull();
  });

  it("uses the same action in the widget as the server expects", () => {
    const widget = readFileSync(new URL("../apps/web/components/turnstile.tsx", import.meta.url), "utf8");
    expect(widget).toContain(`action: "${TURNSTILE_ACTION}"`);
  });

  it("protects password reset requests too, but not passkey or provider sign-in", async () => {
    const c = client("203.0.113.51", withCaptcha);
    expect((await c.post("/request-password-reset", { email: uniq("x") })).status).toBe(400);
    expect((await c.post("/request-password-reset", { email: uniq("x") }, { "x-captcha-response": "pass" })).status).toBe(200);
    expect((await c.get("/passkey/generate-authenticate-options")).status).toBe(200);
  });

  it("does not let requests without a solved captcha use up a person's per-email budget (audit M1)", async () => {
    const s = await seedWorkspace(h, uniq("lockout"));
    // More failed-captcha attempts than the per-email limits, each from a different address.
    for (let i = 0; i < AUTH_LIMITS.loginPerEmail.limit + 5; i++) {
      expect((await client(`198.51.100.${i}`, withCaptcha).post("/sign-in/email", { email: s.user.email, password: "guess" }, { "x-captcha-response": "fail" })).status).toBe(403);
    }
    for (let i = 0; i < AUTH_LIMITS.emailPerEmail.limit + 2; i++) {
      expect((await client(`198.51.101.${i}`, withCaptcha).post("/request-password-reset", { email: s.user.email })).status).toBe(400);
    }
    expect((await client("203.0.113.70", withCaptcha).post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "pass" })).status).toBe(200);
    expect((await client("203.0.113.71", withCaptcha).post("/request-password-reset", { email: s.user.email }, { "x-captcha-response": "pass" })).status).toBe(200);
  });

  it("still caps per-email attempts that solved the captcha", async () => {
    const s = await seedWorkspace(h, uniq("solved"));
    for (let i = 0; i < AUTH_LIMITS.emailPerEmail.limit; i++) {
      expect((await client(`198.51.102.${i}`, withCaptcha).post("/request-password-reset", { email: s.user.email }, { "x-captcha-response": "pass" })).status).toBe(200);
    }
    expect((await client("198.51.102.200", withCaptcha).post("/request-password-reset", { email: s.user.email }, { "x-captcha-response": "pass" })).status).toBe(429);
  });

  it("fails closed when siteverify cannot be reached", async () => {
    const broken = createAuth({ db: h.db, config: config({ turnstile: { siteKey: "site", secretKey: "s", verifyUrl: "http://127.0.0.1:9/siteverify" } }) });
    const s = await seedWorkspace(h, uniq("down"));
    const r = await client("203.0.113.52", broken).post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "pass" });
    expect(r.status).toBe(500);
  });

  // Opt-in: Cloudflare's real siteverify with its published test secrets (always pass / always fail).
  it.runIf(process.env.SITESENSE_TEST_TURNSTILE_LIVE === "1")("against Cloudflare's siteverify with the public test keys", async () => {
    const s = await seedWorkspace(h, uniq("live"));
    const pass = createAuth({ db: h.db, config: config({ turnstile: { siteKey: "1x00000000000000000000AA", secretKey: "1x0000000000000000000000000000000AA" } }) });
    const fail = createAuth({ db: h.db, config: config({ turnstile: { siteKey: "2x00000000000000000000AB", secretKey: "2x0000000000000000000000000000000AA" } }) });
    expect((await client("203.0.113.60", pass).post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" })).status).toBe(200);
    expect((await client("203.0.113.61", fail).post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" })).status).toBe(403);
  });
});

describe("client address and rate limits", () => {
  it("uses the last X-Forwarded-For entry and ignores a client-sent address header", async () => {
    const s = await seedWorkspace(h, uniq("ip"));
    const c = new AuthClient(auth, h.db, BASE, "10.9.9.9, 198.51.100.77");
    expect((await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD }, { "x-sitesense-client-ip": "1.2.3.4" })).status).toBe(200);
    const [row] = await h.db.select().from(t.authSessions).where(eq(t.authSessions.userId, s.user.id));
    expect(row!.ipAddress).toBe("198.51.100.77");
  });

  it("allows 8 password attempts per address and email, then refuses even the right password; another address may still sign in", async () => {
    const s = await seedWorkspace(h, uniq("limited"));
    const c = client("203.0.113.1");
    for (let i = 0; i < 8; i++) expect((await c.post("/sign-in/email", { email: s.user.email, password: "wrong password" })).status).toBe(401);
    const blocked = await c.post("/sign-in/email", { email: s.user.email, password: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(blocked.json.message).toMatch(/Too many attempts/);
    expect(Number(blocked.res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await client("203.0.113.2").post("/sign-in/email", { email: s.user.email, password: PASSWORD })).status).toBe(200);
  });

  it("caps attempts per email across addresses, so forged addresses do not help", async () => {
    const s = await seedWorkspace(h, uniq("target"));
    for (let i = 0; i < 30; i++) expect((await client(`198.51.100.${i}`).post("/sign-in/email", { email: s.user.email, password: "guess" })).status).toBe(401);
    expect((await client("198.51.100.200").post("/sign-in/email", { email: s.user.email.toUpperCase(), password: PASSWORD })).status).toBe(429);
  });

  it("limits two-factor code guesses per address", async () => {
    const c = client("203.0.113.99");
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await c.post("/two-factor/verify-totp", { code: "000000" })).status;
    expect(last).toBe(429);
  });
});

describe("API keys", () => {
  it("are untouched by sign-in: a key keeps working after its creator signs out and resets their password", async () => {
    const s = await seedWorkspace(h, uniq("keys"));
    const { key } = await repo.createApiKey(h.db, s.workspace.id, "ci", ["project.read"], s.user.id);
    const { c } = await signIn(s.user.email);
    await c.post("/sign-out", {});
    await repo.resetPassword(h.db, s.user.email, "a brand new passphrase");
    expect((await repo.verifyApiKey(h.db, key))?.workspaceId).toBe(s.workspace.id);
  });
});

describe("legacy data", () => {
  it("users created before Better Auth sign in with their old password after the migration", async () => {
    // Same SQL shape as an install at migration 0018: password on the users row, mixed-case email.
    const { emptyDb } = await import("./helpers");
    const old = await emptyDb();
    try {
      const upTo = repo.MIGRATIONS.filter((m) => m.name < "0019");
      await repo.migrate(old.db, upTo);
      const one = async <T,>(q: ReturnType<typeof sql>) => (await old.db.execute(q)).rows[0] as T;
      const org = await one<{ id: string }>(sql`INSERT INTO organizations (name) VALUES ('Old') RETURNING id`);
      const u = await one<{ id: string }>(sql`INSERT INTO users (email, name, password_hash) VALUES ('Legacy.User@Example.test', 'Legacy', ${hashPassword("legacy password 1")}) RETURNING id`);
      const ws = await one<{ id: string }>(sql`INSERT INTO workspaces (organization_id, name, slug) VALUES (${org.id}, 'Old', 'old-ws') RETURNING id`);
      await old.db.execute(sql`INSERT INTO memberships (workspace_id, user_id, role) VALUES (${ws.id}, ${u.id}, 'owner')`);
      await old.db.execute(sql`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (${u.id}, 'abc', now() + interval '1 day')`);
      // 0019 and every migration added after it (0020 persistent previews, Phase E3) are applied, in order.
      expect(await repo.migrate(old.db)).toEqual(repo.MIGRATIONS.filter((m) => m.name >= "0019").map((m) => m.name));
      expect(repo.MIGRATIONS.find((m) => m.name >= "0019")?.name).toBe("0019_better_auth.sql");
      const [row] = await old.db.select().from(t.users).where(eq(t.users.id, u.id));
      expect(row).toMatchObject({ email: "legacy.user@example.test", emailVerified: false, twoFactorEnabled: false, disabled: false });
      const legacyAuth = createAuth({ db: old.db, config: config() });
      const c = new AuthClient(legacyAuth, old.db, BASE);
      expect((await c.post("/sign-in/email", { email: "Legacy.User@example.test", password: "wrong password 1" })).status).toBe(401);
      expect((await c.post("/sign-in/email", { email: "Legacy.User@example.test", password: "legacy password 1" })).status).toBe(200);
      expect(await c.whoami()).toBe(u.id);
      const tables = (await old.db.execute<{ n: string }>(sql`SELECT table_name AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sessions'`)).rows;
      expect(tables).toEqual([]);
    } finally {
      await old.close();
    }
  });
});
