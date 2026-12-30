/**
 * API keys follow their creator (audit M3): removed or disabled creators' keys stop working, and a
 * key's scopes are narrowed to the creator's current role.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { freshDb, seedWorkspace } from "./helpers";

const t = repo.schema;
let h: repo.DbHandle;
beforeAll(async () => { h = await freshDb(); });
afterAll(async () => { await h.close(); });

const uniq = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}@example.test`;
const setRole = (ws: string, user: string, role: "owner" | "admin" | "editor" | "viewer") => h.db.update(t.memberships).set({ role }).where(and(eq(t.memberships.workspaceId, ws), eq(t.memberships.userId, user)));

describe("API keys and their creator (audit M3)", () => {
  it("narrows a key's scopes to the creator's current role, and refuses it when none are left", async () => {
    const s = await seedWorkspace(h);
    const { user } = await repo.addMember(h.db, { workspaceId: s.workspace.id, email: uniq("admin"), role: "admin", invitedBy: s.user.id });
    const { key } = await repo.createApiKey(h.db, s.workspace.id, "ops", ["project.read", "crawl.run", "integration.manage"], user.id);
    expect((await repo.verifyApiKey(h.db, key))?.scopes).toEqual(["project.read", "crawl.run", "integration.manage"]);
    await setRole(s.workspace.id, user.id, "viewer");
    expect((await repo.verifyApiKey(h.db, key))?.scopes).toEqual(["project.read"]);
    const { key: manageOnly } = await repo.createApiKey(h.db, s.workspace.id, "manage", ["integration.manage"], user.id);
    expect(await repo.verifyApiKey(h.db, manageOnly)).toBeNull();
  });

  it("refuses the keys of a disabled creator and revokes them", async () => {
    const s = await seedWorkspace(h);
    const email = uniq("editor");
    const { user } = await repo.addMember(h.db, { workspaceId: s.workspace.id, email, role: "editor", invitedBy: s.user.id });
    const { key, record } = await repo.createApiKey(h.db, s.workspace.id, "ci", ["project.read"], user.id);
    expect(await repo.verifyApiKey(h.db, key)).not.toBeNull();
    // Disabled directly in the database (no revocation): verification alone refuses it.
    await h.db.update(t.users).set({ disabled: true }).where(eq(t.users.id, user.id));
    expect(await repo.verifyApiKey(h.db, key)).toBeNull();
    await h.db.update(t.users).set({ disabled: false }).where(eq(t.users.id, user.id));
    expect(await repo.verifyApiKey(h.db, key)).not.toBeNull();
    // Disabled the supported way: the key is revoked, so enabling the user again does not revive it.
    await repo.setUserDisabled(h.db, email, true);
    await repo.setUserDisabled(h.db, email, false);
    expect(await repo.verifyApiKey(h.db, key)).toBeNull();
    const [row] = await h.db.select().from(t.apiKeys).where(eq(t.apiKeys.id, record.id));
    expect(row!.revokedAt).not.toBeNull();
  });

  it("refuses and revokes a removed member's keys in that workspace only", async () => {
    const a = await seedWorkspace(h);
    const b = await seedWorkspace(h);
    const email = uniq("both");
    const { user } = await repo.addMember(h.db, { workspaceId: a.workspace.id, email, role: "editor", invitedBy: a.user.id });
    await repo.addMember(h.db, { workspaceId: b.workspace.id, email, role: "editor", invitedBy: b.user.id });
    const { key: inA, record: recA } = await repo.createApiKey(h.db, a.workspace.id, "a", ["project.read"], user.id);
    const { key: inB } = await repo.createApiKey(h.db, b.workspace.id, "b", ["project.read"], user.id);
    // Membership deleted directly (no revocation): verification alone refuses the key.
    await h.db.delete(t.memberships).where(and(eq(t.memberships.workspaceId, a.workspace.id), eq(t.memberships.userId, user.id)));
    expect(await repo.verifyApiKey(h.db, inA)).toBeNull();
    await repo.addMember(h.db, { workspaceId: a.workspace.id, email, role: "editor", invitedBy: a.user.id });
    expect(await repo.verifyApiKey(h.db, inA)).not.toBeNull();
    // Removed the supported way: revoked for good in A, untouched in B.
    await repo.removeMember(h.db, a.workspace.id, user.id, a.user.id);
    await repo.addMember(h.db, { workspaceId: a.workspace.id, email, role: "editor", invitedBy: a.user.id });
    expect(await repo.verifyApiKey(h.db, inA)).toBeNull();
    const [row] = await h.db.select().from(t.apiKeys).where(eq(t.apiKeys.id, recA.id));
    expect(row!.revokedAt).not.toBeNull();
    expect(await repo.verifyApiKey(h.db, inB)).not.toBeNull();
  });
});
