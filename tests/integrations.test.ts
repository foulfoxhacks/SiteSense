/** The integration provider contract: registry rules, lifecycle, health, isolation, and webhooks behind it. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import {
  availableProviders, checkHealth, connectProvider, IntegrationError, listProviders, overview, registerProvider,
  revokeConnection, setConnectionEnabled, type IntegrationProvider, type ProviderContext,
} from "@sitesense/integrations";
import { freshDb, seedWorkspace } from "./helpers";

const KEY = "integration-test-secret-key-0123456789abcdef";
let h: repo.DbHandle;

/** A provider on the generic store, the way real single-credential adapters will be written. */
const echo: IntegrationProvider<{ endpoint: string; token: string; healthy: boolean }> = {
  kind: "available", id: "test-echo", name: "Echo (test)", category: "developer", description: "test provider",
  auth: "api-key", capabilities: ["test.echo"], configFields: [],
  async validate(_ctx, input) {
    const endpoint = String(input.endpoint ?? "");
    const token = String(input.token ?? "");
    const errors: Record<string, string> = {};
    if (!endpoint.startsWith("https://")) errors.endpoint = "Use https.";
    if (token.length < 8) errors.token = "Token too short.";
    return Object.keys(errors).length ? { ok: false, errors } : { ok: true, config: { endpoint, token, healthy: input.healthy !== false } };
  },
  async connect(ctx, c) {
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, { provider: "test-echo", label: c.endpoint, config: { endpoint: c.endpoint, healthy: c.healthy }, secret: c.token, createdBy: ctx.actorId }, ctx.secretKey);
    return { connection: { id: row.id, providerId: "test-echo", label: row.label, state: "active", facts: [], createdAt: row.createdAt } };
  },
  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, "test-echo")).map((r) => ({
      id: r.id, providerId: "test-echo", label: r.label, facts: [], createdAt: r.createdAt,
      state: r.status === "connected" ? "active" as const : r.status === "disabled" ? "disabled" as const : r.status === "revoked" ? "revoked" as const : "error" as const,
    }));
  },
  async health(ctx, id) {
    const row = (await repo.listIntegrations(ctx.db, ctx.workspaceId, "test-echo")).find((r) => r.id === id);
    if (!row) return null;
    const token = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!token) return { ok: false, state: "failing", detail: "No credential stored." };
    return row.config.healthy ? { ok: true, state: "healthy", detail: `token ends ${token.slice(-2)}` } : { ok: false, state: "failing", detail: "endpoint refused" };
  },
  async setEnabled(ctx, id, enabled) {
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },
  async revoke(ctx, id) {
    return repo.revokeIntegration(ctx.db, ctx.workspaceId, id);
  },
};

let unregister: () => void;
const ctxFor = (s: Awaited<ReturnType<typeof seedWorkspace>>): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: KEY });
const auditActions = async (ws: string) => (await repo.listAuditEvents(h.db, ws)).map((e) => e.action).filter((a) => a.startsWith("integration."));

beforeAll(async () => {
  h = await freshDb();
  unregister = registerProvider(echo);
});
afterAll(async () => {
  unregister();
  await h.close();
});

describe("registry", () => {
  it("has unique ids, complete available providers, and refuses planned or unknown ones", async () => {
    const ids = listProviders().map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of availableProviders()) {
      for (const m of ["validate", "connect", "list", "health", "setEnabled", "revoke"] as const) expect(typeof p[m]).toBe("function");
      expect(p.capabilities.length).toBeGreaterThan(0);
    }
    expect(() => registerProvider(echo)).toThrow(/already registered/);
    const s = await seedWorkspace(h);
    await expect(connectProvider(ctxFor(s), "google-search-console", {})).rejects.toMatchObject({ code: "not-available" });
    await expect(connectProvider(ctxFor(s), "no-such-thing", {})).rejects.toBeInstanceOf(IntegrationError);
  });
});

describe("lifecycle on the generic store", () => {
  it("validates, connects with an encrypted credential, records health, disables and revokes", async () => {
    const s = await seedWorkspace(h);
    const ctx = ctxFor(s);
    const bad = await connectProvider(ctx, "test-echo", { endpoint: "http://x", token: "1" });
    expect(bad).toEqual({ ok: false, errors: { endpoint: "Use https.", token: "Token too short." } });

    const r = await connectProvider(ctx, "test-echo", { endpoint: "https://echo.example", token: "tok-secret-12" });
    if (!r.ok) throw new Error("expected ok");
    const [stored] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, r.connection.id));
    expect(stored!.credentialEnvelope).toBeTruthy();
    expect(stored!.credentialEnvelope).not.toContain("tok-secret-12");
    expect(JSON.stringify(stored!.config)).not.toContain("tok-secret-12");
    expect(JSON.stringify(await repo.listIntegrations(h.db, s.workspace.id))).not.toContain("credentialEnvelope");

    expect(await checkHealth(ctx, "test-echo", r.connection.id)).toEqual({ ok: true, state: "healthy", detail: "token ends 12" });
    const ov = (await overview(ctx)).find((o) => o.provider.id === "test-echo")!;
    expect(ov.connections).toHaveLength(1);
    expect(ov.connections[0]!.health).toMatchObject({ ok: true, state: "healthy" });

    await setConnectionEnabled(ctx, "test-echo", r.connection.id, false);
    expect((await echo.list(ctx))[0]!.state).toBe("disabled");

    await revokeConnection(ctx, "test-echo", r.connection.id);
    const [after] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, r.connection.id));
    expect(after).toMatchObject({ status: "revoked", credentialEnvelope: null });
    expect(await repo.listIntegrationHealth(h.db, s.workspace.id)).toHaveLength(0);
    // A revoked connection cannot be revoked or re-enabled again.
    await expect(revokeConnection(ctx, "test-echo", r.connection.id)).rejects.toMatchObject({ code: "not-found" });
    await expect(setConnectionEnabled(ctx, "test-echo", r.connection.id, true)).rejects.toMatchObject({ code: "not-found" });

    expect(await auditActions(s.workspace.id)).toEqual(expect.arrayContaining(["integration.connect", "integration.disable", "integration.revoke"]));
  });

  it("keeps workspaces apart", async () => {
    const a = await seedWorkspace(h);
    const b = await seedWorkspace(h);
    const r = await connectProvider(ctxFor(a), "test-echo", { endpoint: "https://a.example", token: "tok-a-secret" });
    if (!r.ok) throw new Error("expected ok");
    await checkHealth(ctxFor(a), "test-echo", r.connection.id);
    const ctxB = ctxFor(b);
    await expect(checkHealth(ctxB, "test-echo", r.connection.id)).rejects.toMatchObject({ code: "not-found" });
    await expect(setConnectionEnabled(ctxB, "test-echo", r.connection.id, false)).rejects.toMatchObject({ code: "not-found" });
    await expect(revokeConnection(ctxB, "test-echo", r.connection.id)).rejects.toMatchObject({ code: "not-found" });
    expect(await repo.integrationSecret(h.db, b.workspace.id, r.connection.id, KEY)).toBeNull();
    expect((await overview(ctxB)).flatMap((o) => o.connections)).toHaveLength(0);
    expect(await repo.listIntegrationHealth(h.db, b.workspace.id)).toHaveLength(0);
    expect((await echo.list(ctxFor(a)))[0]!.state).toBe("active");
  });
});

describe("webhooks behind the contract", () => {
  it("validates, connects, reports health from real delivery results, and revokes", async () => {
    const s = await seedWorkspace(h);
    const ctx = ctxFor(s);
    const refused = await connectProvider(ctx, "webhook", { url: "http://127.0.0.1:9/hook", events: ["notification.*"] });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.errors.url).toMatch(/non-public address/);
    expect(await connectProvider(ctx, "webhook", { url: "http://127.0.0.1:9/x", allowPrivateNetwork: true, events: ["bogus"] })).toEqual({ ok: false, errors: { events: "Choose at least one event." } });

    const r = await connectProvider(ctx, "webhook", { url: "http://127.0.0.1:9/hook", events: ["notification.*"], allowPrivateNetwork: true, description: "ops" });
    if (!r.ok) throw new Error("expected ok");
    expect(r.secret).toMatch(/^whsec_/);
    expect(r.connection).toMatchObject({ providerId: "webhook", state: "active", label: "ops (http://127.0.0.1:9/hook)" });

    const id = r.connection.id;
    expect(await checkHealth(ctx, "webhook", id)).toMatchObject({ ok: false, state: "unknown" });
    const [d] = await repo.emitEvent(h.db, s.workspace.id, "test.ping", {}, id);
    await repo.recordDeliveryAttempt(h.db, s.workspace.id, d!, id, { ok: true, final: true, responseStatus: 204, durationMs: 5 });
    expect(await checkHealth(ctx, "webhook", id)).toMatchObject({ ok: true, state: "healthy" });
    const [d2] = await repo.emitEvent(h.db, s.workspace.id, "test.ping", {}, id);
    await repo.recordDeliveryAttempt(h.db, s.workspace.id, d2!, id, { ok: false, final: true, responseStatus: 500, durationMs: 5 });
    expect(await checkHealth(ctx, "webhook", id)).toMatchObject({ ok: false, state: "degraded" });

    await setConnectionEnabled(ctx, "webhook", id, false);
    expect((await repo.listWebhooks(h.db, s.workspace.id))[0]!.enabled).toBe(false);
    await revokeConnection(ctx, "webhook", id);
    expect(await repo.listWebhooks(h.db, s.workspace.id)).toHaveLength(0);
    expect(await auditActions(s.workspace.id)).toEqual(expect.arrayContaining(["integration.connect", "integration.disable", "integration.revoke"]));
  });
});
