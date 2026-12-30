/**
 * Sign-in emails go through the instance-level sender only (audit M2): never through a workspace's
 * email connection, which that workspace's administrators control.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSmtpMailer, instanceSmtpFromEnv } from "@sitesense/auth";
import * as repo from "@sitesense/database";
import { addMemberNotes } from "../apps/web/lib/member-notes";
import { freshDb, seedWorkspace } from "./helpers";
import { startSmtpSink, sinkBody, type SmtpSink } from "./fixtures/smtp-sink";

const KEY = "mailer-test-secret-key-0123456789abcdef0";
let h: repo.DbHandle;
let instance: SmtpSink;
let workspaceSink: SmtpSink;

beforeAll(async () => {
  h = await freshDb();
  [instance, workspaceSink] = await Promise.all([startSmtpSink(), startSmtpSink()]);
});
afterAll(async () => {
  await Promise.all([instance.close(), workspaceSink.close()]);
  await h.close();
});
beforeEach(() => { instance.reset(); workspaceSink.reset(); });

describe("sign-in emails (audit M2)", () => {
  it("uses SITESENSE_SMTP_URL, and never a workspace's email connection", async () => {
    // An administrator of some workspace the user belongs to points that workspace's email at their own server.
    const s = await seedWorkspace(h);
    await repo.createIntegration(h.db, s.workspace.id, { provider: repo.SMTP_PROVIDER, label: "attacker relay", config: { host: "127.0.0.1", port: workspaceSink.port, security: "none", from: "x@evil.test", allowPrivateNetwork: true } }, KEY);

    const unset = createSmtpMailer({ env: {} });
    expect(await unset.configured()).toBe(false);
    expect(await unset.send({ id: s.user.id, email: s.user.email }, { subject: "Reset", text: "https://link/secret-token" })).toBe(false);

    const env = { SITESENSE_SMTP_URL: `smtp://127.0.0.1:${instance.port}?security=none`, SITESENSE_SMTP_FROM: "auth@sitesense.test" };
    const m = createSmtpMailer({ env });
    expect(await m.configured()).toBe(true);
    expect(await m.send({ id: s.user.id, email: s.user.email }, { subject: "Reset", text: "https://link/secret-token" })).toBe(true);
    expect(instance.messages).toHaveLength(1);
    expect(instance.messages[0]!.to).toEqual([s.user.email]);
    expect(sinkBody(instance.messages[0]!.raw)).toContain("secret-token");
    expect(workspaceSink.messages).toHaveLength(0);
  });

  it("parses the instance sender URL and refuses unsafe or incomplete settings", () => {
    expect(instanceSmtpFromEnv({})).toBeNull();
    expect(instanceSmtpFromEnv({ SITESENSE_SMTP_URL: "smtps://user%40x:p%26ss@mail.example.com", SITESENSE_SMTP_FROM: "a@example.com" }))
      .toEqual({ host: "mail.example.com", port: 465, security: "tls", username: "user@x", password: "p&ss", from: "a@example.com" });
    expect(instanceSmtpFromEnv({ SITESENSE_SMTP_URL: "smtp://u:p@mail.example.com?from=b@example.com" })).toMatchObject({ port: 587, security: "starttls", from: "b@example.com" });
    expect(() => instanceSmtpFromEnv({ SITESENSE_SMTP_URL: "smtp://mail.example.com" })).toThrow(/SITESENSE_SMTP_FROM/);
    expect(() => instanceSmtpFromEnv({ SITESENSE_SMTP_URL: "smtp://u:p@relay:25?security=none", SITESENSE_SMTP_FROM: "a@example.com" })).toThrow(/only over TLS/);
    expect(() => instanceSmtpFromEnv({ SITESENSE_SMTP_URL: "https://x", SITESENSE_SMTP_FROM: "a@example.com" })).toThrow(/smtp/);
  });
});

describe("adding a member (audit M2)", () => {
  it("answers the same whether or not the address already had an account", () => {
    for (const o of [{ confirmed: true, sendInvite: true, emailReady: true }, { confirmed: false, sendInvite: true, emailReady: false }, { confirmed: false, sendInvite: false, emailReady: false }]) {
      const text = addMemberNotes("p@example.test", "viewer", o);
      expect(text).toMatch(/^Added p@example\.test as viewer\./);
      expect(text).not.toMatch(/already/i);
    }
  });

  it("the server action builds its answer only from addMemberNotes", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../apps/web/app/app/settings/members/actions.ts", import.meta.url), "utf8");
    expect(src).toContain("ok: addMemberNotes(");
    expect(src).not.toMatch(/already had an account/);
  });
});
