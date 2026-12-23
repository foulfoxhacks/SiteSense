/**
 * The WordPress integration provider (connection, encrypted Application Password, health that only
 * reads, revoke) against a local mock of the REST API. Nothing here talks to a real WordPress site.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { checkHealth, connectProvider, getProvider, revokeConnection, wordpressAdapterFor, type ProviderContext } from "@sitesense/integrations";
import { freshDb, seedWorkspace } from "./helpers";
import { startWordPressMock, WP_APP_PASSWORD, WP_USER, type WordPressMock } from "./fixtures/wordpress-mock";

const KEY = "wordpress-test-secret-key-0123456789abcdef0123";
let h: repo.DbHandle;
let m: WordPressMock;
beforeAll(async () => { h = await freshDb(); m = await startWordPressMock(); });
afterAll(async () => { await m.close(); await h.close(); });
type Seeded = Awaited<ReturnType<typeof seedWorkspace>>;
const ctxFor = (s: Seeded): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: KEY });

describe("WordPress provider", () => {
  it("is listed as an available website provider", () => {
    expect(getProvider("wordpress")).toMatchObject({ kind: "available", category: "websites", capabilities: ["site.remediate"] });
  });

  it("validates the address and credentials, stores the password encrypted and checks health without writing", async () => {
    const s = await seedWorkspace(h);
    expect(await connectProvider(ctxFor(s), "wordpress", { siteUrl: m.origin, username: WP_USER, appPassword: WP_APP_PASSWORD })).toMatchObject({ ok: false, errors: { siteUrl: expect.stringMatching(/https/) } });
    expect(await connectProvider(ctxFor(s), "wordpress", { siteUrl: m.origin, username: WP_USER, appPassword: "wrong password here 1234", allowPrivateNetwork: true })).toMatchObject({ ok: false, errors: { appPassword: expect.stringMatching(/did not accept/) } });
    expect(await connectProvider(ctxFor(s), "wordpress", { siteUrl: m.origin, username: "a b", appPassword: "short", allowPrivateNetwork: true })).toMatchObject({ ok: false, errors: { username: expect.any(String), appPassword: expect.any(String) } });
    m.log.length = 0;
    const r = await connectProvider(ctxFor(s), "wordpress", { siteUrl: m.origin, username: WP_USER, appPassword: WP_APP_PASSWORD, allowPrivateNetwork: true });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const [row] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.id, r.connection.id));
    expect(row!.config).toMatchObject({ siteUrl: m.origin, username: WP_USER, siteName: "Fixture WP", seo: "yoast" });
    expect(JSON.stringify(row)).not.toContain(WP_APP_PASSWORD);
    const events = await h.db.select().from(repo.schema.auditEvents).where(eq(repo.schema.auditEvents.workspaceId, s.workspace.id));
    expect(JSON.stringify(events)).not.toContain(WP_APP_PASSWORD);
    expect(await checkHealth(ctxFor(s), "wordpress", r.connection.id)).toMatchObject({ ok: true, state: "healthy" });
    expect(m.log.every((l) => l.method === "GET")).toBe(true);
    const a = await wordpressAdapterFor(ctxFor(s), r.connection.id);
    expect(await a!.readPage("/about/")).toMatchObject({ source: "page 2" });
    // Another workspace cannot use the connection.
    const other = await seedWorkspace(h);
    expect(await wordpressAdapterFor(ctxFor(other), r.connection.id)).toBeNull();
    // Revoke erases the password.
    await revokeConnection(ctxFor(s), "wordpress", r.connection.id);
    expect(await repo.integrationSecret(h.db, s.workspace.id, r.connection.id, KEY)).toBeNull();
    expect(await wordpressAdapterFor(ctxFor(s), r.connection.id)).toBeNull();
  });
});
