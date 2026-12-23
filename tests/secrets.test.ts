/** Rotating SITESENSE_SECRET_KEY: every stored credential is re-encrypted in one transaction, or none is. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { decryptSecret } from "@sitesense/core";
import { freshDb, seedWorkspace } from "./helpers";

const OLD = "old-secret-key-0123456789abcdef-0123456789";
const NEW = "new-secret-key-abcdef0123456789-9876543210";
let h: repo.DbHandle;

beforeAll(async () => { h = await freshDb(); });
afterAll(async () => { await h.close(); });

async function seed() {
  const s = await seedWorkspace(h);
  const { webhook, secret } = await repo.createWebhook(h.db, s.workspace.id, { url: "https://hooks.example.test/a", events: ["*"] }, OLD);
  const smtp = await repo.createIntegration(h.db, s.workspace.id, { provider: "smtp", label: "mail", config: { host: "smtp.example.test" }, secret: "smtp-password-1" }, OLD);
  const noCredential = await repo.createIntegration(h.db, s.workspace.id, { provider: "smtp", label: "relay", config: { host: "10.0.0.5" } }, OLD);
  const revoked = await repo.createIntegration(h.db, s.workspace.id, { provider: "smtp", label: "gone", config: {}, secret: "erased" }, OLD);
  await repo.revokeIntegration(h.db, s.workspace.id, revoked.id);
  return { s, webhook, secret, smtp, noCredential };
}

const envelopes = async () => ({
  hooks: await h.db.select({ id: repo.schema.webhooks.id, env: repo.schema.webhooks.secretEnvelope }).from(repo.schema.webhooks),
  creds: await h.db.select({ id: repo.schema.integrations.id, env: repo.schema.integrations.credentialEnvelope }).from(repo.schema.integrations),
});

describe("secret key rotation", () => {
  it("re-encrypts webhook secrets and integration credentials so only the new key opens them", async () => {
    const a = await seed();
    const b = await seed();
    const r = await repo.rotateSecrets(h.db, OLD, NEW);
    expect(r).toEqual({ webhookSecrets: 2, integrationCredentials: 2, dryRun: false });
    for (const x of [a, b]) {
      const [w] = await h.db.select().from(repo.schema.webhooks).where(eq(repo.schema.webhooks.id, x.webhook.id));
      expect(decryptSecret(w!.secretEnvelope, NEW)).toBe(x.secret);
      expect(() => decryptSecret(w!.secretEnvelope, OLD)).toThrow();
      expect(await repo.integrationSecret(h.db, x.s.workspace.id, x.smtp.id, NEW)).toBe("smtp-password-1");
      await expect(repo.integrationSecret(h.db, x.s.workspace.id, x.smtp.id, OLD)).rejects.toThrow();
      expect(await repo.integrationSecret(h.db, x.s.workspace.id, x.noCredential.id, NEW)).toBeNull();
    }
    // Rotating back works the same way.
    expect(await repo.rotateSecrets(h.db, NEW, OLD)).toMatchObject({ webhookSecrets: 2, integrationCredentials: 2 });
    expect(await repo.integrationSecret(h.db, a.s.workspace.id, a.smtp.id, OLD)).toBe("smtp-password-1");
  });

  it("changes nothing in a dry run", async () => {
    const before = await envelopes();
    expect(await repo.rotateSecrets(h.db, OLD, NEW, { dryRun: true })).toMatchObject({ dryRun: true, webhookSecrets: 2 });
    expect(await envelopes()).toEqual(before);
  });

  it("changes nothing when the current key is wrong, or when any one record cannot be decrypted", async () => {
    const before = await envelopes();
    const wrong = await repo.rotateSecrets(h.db, "not-the-key-0123456789abcdef-0123456789", NEW).catch((e) => e);
    expect(wrong).toBeInstanceOf(repo.SecretRotationError);
    expect(wrong.failures).toHaveLength(4);
    expect(await envelopes()).toEqual(before);

    // One record encrypted with some other key: the rest must not be rotated either.
    const c = await seed();
    await h.db.update(repo.schema.webhooks).set({ secretEnvelope: (await import("@sitesense/core")).encryptSecret("x", "stray-key-0123456789abcdef-0123456789ab") }).where(eq(repo.schema.webhooks.id, c.webhook.id));
    const mid = await envelopes();
    const one = await repo.rotateSecrets(h.db, OLD, NEW).catch((e) => e);
    expect(one).toBeInstanceOf(repo.SecretRotationError);
    expect(one.failures).toEqual([{ table: "webhooks", id: c.webhook.id }]);
    expect(await envelopes()).toEqual(mid);
  });

  it("refuses a short or unchanged new key", async () => {
    await expect(repo.rotateSecrets(h.db, OLD, "short")).rejects.toThrow(/at least 32/);
    await expect(repo.rotateSecrets(h.db, OLD, OLD)).rejects.toThrow(/same as the current key/);
  });
});
