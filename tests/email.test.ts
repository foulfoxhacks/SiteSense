/**
 * Email notifications: the SMTP client against a local sink (STARTTLS, TLS, AUTH, refusals, SSRF),
 * the smtp provider behind the integration contract, and delivery through the Execution Fabric.
 * Every server here is a test sink on 127.0.0.1; no mail leaves the machine.
 */
import { createServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { buildMessage, smtpSend, smtpVerify, SmtpError, type SmtpOptions } from "@sitesense/core";
import { checkHealth, connectProvider, revokeConnection, setConnectionEnabled, smtpProvider, type ProviderContext } from "@sitesense/integrations";
import { deliverEmail, runOnce } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "./helpers";
import { startSmtpSink, sinkBody, sinkHeader, type SmtpSink } from "./fixtures/smtp-sink";
import { TEST_TLS_CERT } from "./fixtures/test-tls";

const KEY = "email-test-secret-key-0123456789abcdef0";
const AUTH = { user: "relay-user", pass: "relay-pass-Secret1" };
let h: repo.DbHandle;
let plain: SmtpSink; // no TLS, no AUTH: a relay on the local network
let starttls: SmtpSink; // STARTTLS + AUTH PLAIN/LOGIN
let implicit: SmtpSink; // implicit TLS + AUTH LOGIN only

beforeAll(async () => {
  process.env.SITESENSE_SECRET_KEY = KEY;
  h = await freshDb();
  [plain, starttls, implicit] = await Promise.all([
    startSmtpSink(),
    startSmtpSink({ tls: "starttls", auth: AUTH }),
    startSmtpSink({ tls: "implicit", auth: { ...AUTH, mechs: ["LOGIN"] } }),
  ]);
});
afterAll(async () => {
  await Promise.all([plain.close(), starttls.close(), implicit.close()]);
  await h.close();
});
beforeEach(() => { plain.reset(); starttls.reset(); implicit.reset(); });

const local = (port: number, more: Partial<SmtpOptions> = {}): SmtpOptions => ({ host: "127.0.0.1", port, security: "none", allowPrivateNetwork: true, timeoutMs: 5000, ...more });
const msg = { from: "alerts@example.test", to: ["ops@example.test"], subject: "Hello", text: "Body" };

describe("SMTP client", () => {
  it("upgrades with STARTTLS before signing in, and verifies the certificate", async () => {
    const v = await smtpVerify(local(starttls.port, { security: "starttls", username: AUTH.user, password: AUTH.pass, tls: { ca: TEST_TLS_CERT } }));
    expect(v).toMatchObject({ tls: true, authenticated: true });
    const iStarttls = starttls.commands.indexOf("STARTTLS");
    const iAuth = starttls.commands.findIndex((c) => c.startsWith("AUTH"));
    expect(iStarttls).toBeGreaterThanOrEqual(0);
    expect(iAuth).toBeGreaterThan(iStarttls);
    // Without trusting the test CA the self-signed certificate is refused, before any password is sent.
    starttls.reset();
    await expect(smtpVerify(local(starttls.port, { security: "starttls", username: AUTH.user, password: AUTH.pass }))).rejects.toThrow(/self[- ]signed|certificate/i);
    expect(starttls.commands.some((c) => c.startsWith("AUTH"))).toBe(false);
  });

  it("signs in with LOGIN over implicit TLS and sends a message", async () => {
    const r = await smtpSend(local(implicit.port, { security: "tls", username: AUTH.user, password: AUTH.pass, tls: { ca: TEST_TLS_CERT } }), msg);
    expect(r.accepted).toEqual(["ops@example.test"]);
    expect(implicit.messages).toHaveLength(1);
    expect(implicit.messages[0]).toMatchObject({ from: "alerts@example.test", to: ["ops@example.test"], user: AUTH.user, tls: true });
    expect(sinkBody(implicit.messages[0]!.raw)).toBe("Body");
  });

  it("reports a refused sign-in as a permanent error", async () => {
    const e = await smtpVerify(local(starttls.port, { security: "starttls", username: AUTH.user, password: "wrong", tls: { ca: TEST_TLS_CERT } })).catch((x) => x);
    expect(e).toBeInstanceOf(SmtpError);
    expect(e).toMatchObject({ stage: "auth", code: 535, permanent: true });
  });

  it("never sends a password without TLS", async () => {
    // STARTTLS required, but the server offers only AUTH in plain text: no downgrade, no AUTH.
    const plainAuth = await startSmtpSink({ auth: AUTH });
    try {
      const e = await smtpVerify(local(plainAuth.port, { security: "starttls", username: AUTH.user, password: AUTH.pass })).catch((x) => x);
      expect(e).toMatchObject({ stage: "starttls", permanent: true });
      expect(e.message).toMatch(/does not offer STARTTLS/);
      expect(plainAuth.commands.filter((c) => !c.startsWith("EHLO"))).toEqual([]);
    } finally {
      await plainAuth.close();
    }
    // A username with no TLS at all is refused before connecting.
    plain.reset();
    await expect(smtpVerify(local(plain.port, { username: "u", password: "p" }))).rejects.toThrow(/without TLS/);
    expect(plain.commands).toHaveLength(0);
  });

  it("refuses private and local hosts unless private networks are allowed", async () => {
    await expect(smtpVerify({ ...local(plain.port), allowPrivateNetwork: false })).rejects.toThrow(/non-public address 127\.0\.0\.1/);
    await expect(smtpVerify({ ...local(plain.port), host: "mail.example.test", allowPrivateNetwork: false, resolve: async () => ["10.1.2.3"] })).rejects.toThrow(/non-public address 10\.1\.2\.3/);
    await expect(smtpVerify({ ...local(plain.port), host: "localhost", allowPrivateNetwork: false })).rejects.toThrow(/local name/);
    expect(plain.commands).toHaveLength(0);
  });

  it("builds safe headers: no injection, encoded non-ASCII subjects", async () => {
    const raw = buildMessage({ ...msg, subject: "Crawl done\r\nBcc: victim@example.test", headers: { "X-Test": "1" } }, "<id@example.test>");
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(sinkHeader(raw, "Subject")).toBe("Crawl done Bcc: victim@example.test");
    expect(() => buildMessage({ ...msg, headers: { "X-Test": "a\r\nBcc: x@example.test" } }, "<id@example.test>")).toThrow(/line breaks/);
    expect(() => buildMessage({ ...msg, to: ["not an address"] }, "<id@example.test>")).toThrow(/valid email/);
    const enc = buildMessage({ ...msg, subject: "Prüfung — Überwachung" }, "<id@example.test>");
    const subject = sinkHeader(enc, "Subject")!;
    expect(subject).toMatch(/^=\?UTF-8\?B\?/);
    expect(subject.split(" ").map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf8")).join("")).toBe("Prüfung — Überwachung");
  });

  it("delivers to accepted recipients and reports refused ones; fails when all are refused", async () => {
    plain.rcptReply = (a) => (a.startsWith("nobody") ? "550 5.1.1 No such user" : null);
    const r = await smtpSend(local(plain.port), { ...msg, to: ["ops@example.test", "nobody@example.test"] });
    expect(r.accepted).toEqual(["ops@example.test"]);
    expect(r.rejected).toEqual([{ address: "nobody@example.test", reply: "550 5.1.1 No such user" }]);
    expect(plain.messages[0]!.to).toEqual(["ops@example.test"]);
    const e = await smtpSend(local(plain.port), { ...msg, to: ["nobody@example.test"] }).catch((x) => x);
    expect(e).toMatchObject({ stage: "rcpt", code: 550, permanent: true });
  });

  it("times out on a server that never answers", async () => {
    const silent = createServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    try {
      const port = (silent.address() as AddressInfo).port;
      await expect(smtpVerify(local(port, { timeoutMs: 300 }))).rejects.toThrow(/No answer/);
    } finally {
      silent.close();
    }
  });
});

const ctxFor = (s: Awaited<ReturnType<typeof seedWorkspace>>): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: KEY, tlsCa: TEST_TLS_CERT });
const plainInput = (more: Record<string, unknown> = {}) => ({ host: "127.0.0.1", port: String(plain.port), security: "none", from: "alerts@example.test", recipients: "ops@example.test, lead@example.test", events: ["notification.*"], allowPrivateNetwork: "on", ...more });
const drain = async () => { while (await runOnce(h.db, "email-worker", 60_000)); };
const releaseBackoff = () => h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.type, repo.EMAIL_JOB));
const conn = async (id: string) => (await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, id)))[0]!;

async function connectPlain(s: Awaited<ReturnType<typeof seedWorkspace>>, more: Record<string, unknown> = {}) {
  const r = await connectProvider(ctxFor(s), "smtp", plainInput(more));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.connection.id;
}

describe("smtp provider", () => {
  it("validates input and refuses unsafe settings", async () => {
    const s = await seedWorkspace(h);
    const v = (input: Record<string, unknown>) => smtpProvider.validate(ctxFor(s), input);
    const bad = await v({ host: "smtp://x", from: "nope", recipients: "", events: [] });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && Object.keys(bad.errors).sort()).toEqual(["events", "from", "host", "recipients"]);
    const priv = await v(plainInput({ allowPrivateNetwork: undefined, security: "starttls" }));
    expect(!priv.ok && priv.errors.host).toMatch(/non-public address.*Allow private network/);
    const unencrypted = await v(plainInput({ host: "203.0.113.10", allowPrivateNetwork: undefined }));
    expect(!unencrypted.ok && unencrypted.errors.security).toMatch(/only allowed for a server on your own network/);
    const plainAuth = await v(plainInput({ username: "u", password: "p" }));
    expect(!plainAuth.ok && plainAuth.errors.security).toMatch(/Sign-in needs an encrypted connection/);
    const tooMany = await v(plainInput({ recipients: Array.from({ length: 11 }, (_, i) => `r${i}@example.test`).join("\n") }));
    expect(!tooMany.ok && tooMany.errors.recipients).toMatch(/at most 10/);
    const noPass = await v(plainInput({ security: "starttls", username: "u" }));
    expect(!noPass.ok && noPass.errors.password).toMatch(/Enter the password/);
    const ok = await v(plainInput({ security: "tls", port: "" }));
    expect(ok.ok && ok.config).toMatchObject({ port: 465, recipients: ["ops@example.test", "lead@example.test"], label: "alerts@example.test via 127.0.0.1" });
  });

  it("stores the password encrypted and checks health with a real EHLO + AUTH", async () => {
    const s = await seedWorkspace(h);
    const ctx = ctxFor(s);
    const r = await connectProvider(ctx, "smtp", { ...plainInput(), port: String(starttls.port), security: "starttls", username: AUTH.user, password: AUTH.pass, label: "Ops mail" });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const row = await conn(r.connection.id);
    expect(row.credentialEnvelope).toBeTruthy();
    expect(row.credentialEnvelope).not.toContain(AUTH.pass);
    expect(JSON.stringify(row.config)).not.toContain(AUTH.pass);
    expect(JSON.stringify(await repo.listIntegrations(h.db, s.workspace.id))).not.toContain(AUTH.pass);

    const healthy = await checkHealth(ctx, "smtp", r.connection.id);
    expect(healthy).toMatchObject({ ok: true, state: "healthy" });
    expect(healthy.detail).toMatch(/over TLS and signed in.*Nothing delivered yet/);
    expect(starttls.commands.some((c) => c.startsWith("AUTH PLAIN"))).toBe(true);
    expect(starttls.messages).toHaveLength(0);

    // A password changed on the server shows up as failing.
    await h.db.update(repo.schema.integrations).set({ credentialEnvelope: (await import("@sitesense/core")).encryptSecret("stale-password", KEY) }).where(eq(repo.schema.integrations.id, r.connection.id));
    const failing = await checkHealth(ctx, "smtp", r.connection.id);
    expect(failing).toMatchObject({ ok: false, state: "failing" });
    expect(failing.detail).toMatch(/Sign-in refused: 535/);
    expect(failing.detail).not.toContain("stale-password");
    expect((await repo.listIntegrationHealth(h.db, s.workspace.id))[0]).toMatchObject({ state: "failing" });
  });
});

describe("email delivery through the Execution Fabric", () => {
  it("emails subscribed notifications to every recipient", async () => {
    const s = await seedWorkspace(h);
    const id = await connectPlain(s);
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "high", title: "Crawl failed: example.com", body: "Timed out after 3 attempts.", link: "/app/automation/abc" });
    await drain();
    expect(plain.messages).toHaveLength(1);
    const m = plain.messages[0]!;
    expect(m.to).toEqual(["ops@example.test", "lead@example.test"]);
    expect(sinkHeader(m.raw, "Subject")).toBe("[SiteSense] Crawl failed: example.com");
    expect(sinkHeader(m.raw, "X-SiteSense-Event")).toBe("notification.action");
    expect(sinkHeader(m.raw, "Auto-Submitted")).toBe("auto-generated");
    const body = sinkBody(m.raw);
    expect(body).toContain("Timed out after 3 attempts.");
    expect(body).toContain("Severity: high");
    expect(body).toContain("/app/automation/abc");
    const [d] = await repo.listEmailDeliveries(h.db, s.workspace.id);
    expect(d!.d).toMatchObject({ status: "succeeded", attempts: 1, replyCode: 250 });
    expect(sinkHeader(m.raw, "X-SiteSense-Delivery")).toBe(d!.d.id);
    expect((await conn(id)).lastSuccessAt).toBeTruthy();
    expect(await checkHealth(ctxFor(s), "smtp", id)).toMatchObject({ ok: true, state: "healthy", detail: expect.stringMatching(/Last delivery succeeded/) });
  });

  it("does not email unsubscribed events, other workspaces, or connections that are off", async () => {
    const a = await seedWorkspace(h);
    const b = await seedWorkspace(h);
    await connectPlain(a, { events: ["notification.approval"] });
    const off = await connectPlain(b);
    await setConnectionEnabled(ctxFor(b), "smtp", off, false);
    await repo.notify(h.db, a.workspace.id, { kind: "action", severity: "info", title: "not subscribed" });
    await repo.notify(h.db, b.workspace.id, { kind: "approval", severity: "info", title: "connection is off" });
    await drain();
    expect(plain.messages).toHaveLength(0);
    expect(await repo.listEmailDeliveries(h.db, a.workspace.id)).toHaveLength(0);
    expect(await repo.listEmailDeliveries(h.db, b.workspace.id)).toHaveLength(0);
  });

  it("retries temporary refusals with backoff, then marks the delivery failed", async () => {
    const s = await seedWorkspace(h);
    const id = await connectPlain(s);
    plain.dataReply = () => "451 4.3.0 Try again later";
    await repo.queueEmailDeliveries(h.db, s.workspace.id, "email.test", {}, id);
    for (let i = 0; i < 5; i++) { await drain(); await releaseBackoff(); }
    await drain();
    expect(plain.commands.filter((c) => c === "DATA")).toHaveLength(5);
    const [d] = await repo.listEmailDeliveries(h.db, s.workspace.id);
    expect(d!.d).toMatchObject({ status: "failed", attempts: 5, replyCode: 451 });
    expect((await conn(id)).consecutiveFailures).toBe(1);
    expect(await checkHealth(ctxFor(s), "smtp", id)).toMatchObject({ ok: false, state: "degraded" });
    // A success resets the count.
    plain.dataReply = () => null;
    await repo.queueEmailDeliveries(h.db, s.workspace.id, "email.test", {}, id);
    await drain();
    expect((await conn(id)).consecutiveFailures).toBe(0);
  });

  it("does not retry permanent refusals", async () => {
    const s = await seedWorkspace(h);
    await connectPlain(s);
    plain.dataReply = () => "554 5.6.0 Message rejected";
    await repo.queueEmailDeliveries(h.db, s.workspace.id, "email.test", {});
    // email.test is not a subscribed event: nothing queued without an explicit connection.
    expect(await repo.listEmailDeliveries(h.db, s.workspace.id)).toHaveLength(0);
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "x" });
    await drain(); await releaseBackoff(); await drain();
    expect(plain.commands.filter((c) => c === "DATA")).toHaveLength(1);
    const [d] = await repo.listEmailDeliveries(h.db, s.workspace.id);
    expect(d!.d).toMatchObject({ status: "failed", attempts: 1, replyCode: 554 });
    const [job] = await h.db.select().from(repo.schema.jobs).where(eq(repo.schema.jobs.type, repo.EMAIL_JOB)).orderBy(repo.schema.jobs.createdAt);
    expect(job).toBeTruthy();
  });

  it("turns a connection off after repeated failed deliveries, and back on with a fresh count", async () => {
    const s = await seedWorkspace(h);
    const id = await connectPlain(s);
    await h.db.update(repo.schema.integrations).set({ consecutiveFailures: repo.EMAIL_DISABLE_AFTER - 1 }).where(eq(repo.schema.integrations.id, id));
    plain.dataReply = () => "554 5.6.0 Message rejected";
    await repo.queueEmailDeliveries(h.db, s.workspace.id, "email.test", {}, id);
    await drain();
    expect(await conn(id)).toMatchObject({ status: "disabled", consecutiveFailures: repo.EMAIL_DISABLE_AFTER, lastError: expect.stringMatching(/554/) });
    expect(await checkHealth(ctxFor(s), "smtp", id)).toMatchObject({ state: "failing", detail: expect.stringMatching(/Switched off after 20/) });
    expect(await repo.queueEmailDeliveries(h.db, s.workspace.id, "notification.action", {})).toHaveLength(0);
    await setConnectionEnabled(ctxFor(s), "smtp", id, true);
    expect(await conn(id)).toMatchObject({ status: "connected", consecutiveFailures: 0 });
  });

  it("delivers over STARTTLS with sign-in", async () => {
    const s = await seedWorkspace(h);
    const r = await connectProvider(ctxFor(s), "smtp", { ...plainInput(), port: String(starttls.port), security: "starttls", username: AUTH.user, password: AUTH.pass });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const [deliveryId] = await repo.queueEmailDeliveries(h.db, s.workspace.id, "email.test", { message: "hello" }, r.connection.id);
    const out = await deliverEmail(h.db, { workspaceId: s.workspace.id, payload: { deliveryId }, attempts: 1, maxAttempts: 5 }, { secretKey: KEY, tlsCa: TEST_TLS_CERT, publicUrl: "https://sitesense.example.test/" });
    expect(out).toMatchObject({ delivered: true, accepted: 2 });
    expect(starttls.messages[0]).toMatchObject({ user: AUTH.user, tls: true });
    expect(sinkHeader(starttls.messages[0]!.raw, "Subject")).toBe("[SiteSense] Test email");
    expect(sinkBody(starttls.messages[0]!.raw)).toContain("hello");
  });

  it("stops delivering once a connection is removed, and erases the password", async () => {
    const s = await seedWorkspace(h);
    const r = await connectProvider(ctxFor(s), "smtp", { ...plainInput(), port: String(starttls.port), security: "starttls", username: AUTH.user, password: AUTH.pass });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "queued before removal" });
    await revokeConnection(ctxFor(s), "smtp", r.connection.id);
    expect(await conn(r.connection.id)).toMatchObject({ status: "revoked", credentialEnvelope: null });
    expect(await smtpProvider.list(ctxFor(s))).toHaveLength(0);
    await drain();
    expect(starttls.messages).toHaveLength(0);
    const [d] = await repo.listEmailDeliveries(h.db, s.workspace.id);
    expect(d!.d).toMatchObject({ status: "failed", error: "Connection removed before delivery" });
    expect((await repo.listAuditEvents(h.db, s.workspace.id)).map((e) => e.action)).toEqual(expect.arrayContaining(["integration.connect", "integration.revoke"]));
  });
});
