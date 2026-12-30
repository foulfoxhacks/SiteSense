/**
 * Remediation: plan → approval bound to the plan fingerprint → apply job on the Execution Fabric →
 * snapshot → write → verification → applied or automatic rollback. Uses temporary copies of the
 * fixture projects served by the local static server, and the WordPress mock. Faults are injected
 * through a registered adapter (the same mechanism plugins use), not through hooks in product code.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { registerAdapter, StaticHtmlAdapter, startStaticServer, type SiteAdapter, type StaticServer } from "@sitesense/adapters";
import { connectProvider } from "@sitesense/integrations";
import {
  approveRemediation, cancelRemediation, proposeRemediation, rejectRemediation, RemediationError, requestRollback, runOnce, saveSiteConnection, type Person,
} from "@sitesense/autopilot";
import { principalHas, roleHas } from "@sitesense/policies";
import { createWebsite, freshDb, seedWorkspace } from "./helpers";
import { copyProject, hashTree, PROJECTS_DIR, removeDir } from "./fixtures/projects";
import { startWordPressMock, WP_APP_PASSWORD, WP_USER, type WordPressMock } from "./fixtures/wordpress-mock";

const KEY = "remediation-test-secret-key-0123456789abcdef01";
let h: repo.DbHandle;
let base: string;
let fixtureHash: string;
const servers: StaticServer[] = [];
const prev = { key: process.env.SITESENSE_SECRET_KEY, roots: process.env.SITESENSE_ADAPTER_ROOTS };

// Fault injection through a registered adapter kind that wraps the static adapter.
const fault: { failWriteAt?: number; staleReadPage?: boolean; onWrite?: (i: number) => Promise<void>; writes: number } = { writes: 0 };
let unregister: () => void;

beforeAll(async () => {
  fixtureHash = await hashTree(PROJECTS_DIR);
  base = await mkdtemp(join(tmpdir(), "ss-remediation-"));
  await mkdir(join(base, "sites"));
  process.env.SITESENSE_SECRET_KEY = KEY;
  process.env.SITESENSE_ADAPTER_ROOTS = join(base, "sites");
  h = await freshDb();
  unregister = registerAdapter({
    kind: "faulty-static", label: "Static HTML (test faults)", location: "folder",
    open: async (c, ctx) => {
      const inner = await StaticHtmlAdapter.open({ root: String(c.root), origin: ctx.siteUrl });
      const a: SiteAdapter = {
        kind: "faulty-static", label: "Static HTML (test faults)", supports: inner.supports,
        detect: () => inner.detect(), plan: async (ops) => ({ ...(await inner.plan(ops)), adapter: "faulty-static" }), read: (t) => inner.read(t),
        readPage: async (p) => { const s = await inner.readPage(p); return fault.staleReadPage && s ? { ...s, title: "stale title" } : s; },
        write: async (t, v) => { const i = fault.writes++; await fault.onWrite?.(i); if (fault.failWriteAt === i) throw new Error("injected write fault"); return inner.write(t, v); },
      };
      return a;
    },
  });
});
afterEach(() => { fault.failWriteAt = undefined; fault.staleReadPage = false; fault.onWrite = undefined; fault.writes = 0; });
afterAll(async () => {
  unregister();
  for (const s of servers) await s.close();
  await h.close();
  await removeDir(base);
  if (prev.key === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = prev.key;
  if (prev.roots === undefined) delete process.env.SITESENSE_ADAPTER_ROOTS; else process.env.SITESENSE_ADAPTER_ROOTS = prev.roots;
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

const ctx = () => ({ secretKey: KEY, verifyAttempts: 2, verifyDelayMs: 100 });
const drain = async () => {
  for (let i = 0; i < 4; i++) {
    while (await runOnce(h.db, "remediation-worker", 60_000));
    await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.status, "queued"));
  }
};
type Seeded = Awaited<ReturnType<typeof seedWorkspace>>;
async function member(s: Seeded, role: Person["role"]): Promise<Person> {
  const [u] = await h.db.insert(repo.schema.users).values({ email: `${role}-${Math.random().toString(36).slice(2)}@example.test`, name: `The ${role}` }).returning();
  await h.db.insert(repo.schema.memberships).values({ workspaceId: s.workspace.id, userId: u!.id, role });
  return { id: u!.id, role, name: u!.name };
}

/** A workspace with a static fixture site copied under the allowed root and served on 127.0.0.1. */
async function setup(opts: { kind?: string; liveVerify?: boolean; budget?: number; project?: "static-site" | "nextjs-app"; serve?: string } = {}) {
  const s = await seedWorkspace(h);
  const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
  const editor = await member(s, "editor");
  const root = await copyProject(opts.project ?? "static-site", join(base, "sites"));
  const server = await startStaticServer(opts.serve ?? root);
  servers.push(server);
  const site = await createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `${server.url}/`, allowPrivateNetwork: true });
  await saveSiteConnection(h.db, s.workspace.id, owner, { websiteId: site.id, kind: opts.kind ?? (opts.project === "nextjs-app" ? "nextjs" : "static"), root, liveVerify: opts.liveVerify ?? true }, ctx());
  await repo.setBudgetLimit(h.db, s.workspace.id, "remediations", opts.budget ?? 10);
  return { s, ws: s.workspace.id, owner, editor, root, site, server, original: await hashTree(root) };
}
const editorPrincipal = (p: Person) => ({ kind: "user" as const, id: p.id, role: p.role });
const get = async (ws: string, id: string) => (await repo.getRemediation(h.db, ws, id))!;
const trail = async (ws: string, id: string) => (await repo.remediationAuditTrail(h.db, ws, id)).map((e) => e.action);
const budgetUsed = async (ws: string) => (await repo.budgetsFor(h.db, ws)).find((b) => b.kind === "remediations")!.used;

describe("permissions", () => {
  it("only owners and admins approve; API keys and agents never hold remediation.approve", () => {
    expect(roleHas("owner", "remediation.approve")).toBe(true);
    expect(roleHas("admin", "remediation.approve")).toBe(true);
    expect(roleHas("editor", "remediation.approve")).toBe(false);
    expect(principalHas({ kind: "api_key", id: "k", scopes: ["remediation.approve", "project.write"] }, "remediation.approve")).toBe(false);
    expect(principalHas({ kind: "agent", id: "a", agentType: "seo" }, "remediation.approve")).toBe(false);
  });

  it("editors propose but cannot approve; viewers cannot propose; only admins connect sites; folders must be under the allowed roots", async () => {
    const { s, ws, editor, site, root, owner } = await setup();
    const viewer = await member(s, "viewer");
    await expect(proposeRemediation(h.db, ws, editorPrincipal(viewer), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "X" }] }, ctx())).rejects.toMatchObject({ code: "forbidden" });
    await expect(proposeRemediation(h.db, ws, { kind: "api_key", id: "k1", scopes: ["audit.read"] }, { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "X" }] }, ctx())).rejects.toMatchObject({ code: "forbidden" });
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(editor), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Editor title" }] }, ctx());
    expect(r.status).toBe("awaiting_approval");
    await expect(approveRemediation(h.db, ws, editor, r.id, r.fingerprint)).rejects.toMatchObject({ code: "forbidden" });
    await expect(rejectRemediation(h.db, ws, editor, r.id, "no")).rejects.toMatchObject({ code: "forbidden" });
    await expect(saveSiteConnection(h.db, ws, editor, { websiteId: site.id, kind: "static", root, liveVerify: false }, ctx())).rejects.toMatchObject({ code: "forbidden" });
    const outside = await mkdtemp(join(tmpdir(), "ss-outside-root-"));
    await expect(saveSiteConnection(h.db, ws, owner, { websiteId: site.id, kind: "static", root: outside, liveVerify: false }, ctx())).rejects.toThrow(/must be inside/);
    await removeDir(outside);
    // An API key with project.write can propose (MCP, REST); proposing never approves.
    const viaKey = await proposeRemediation(h.db, ws, { kind: "api_key", id: "k2", scopes: ["project.write"] }, { websiteId: site.id, ops: [{ kind: "set-title", path: "/about", value: "Key title" }] }, ctx());
    expect(viaKey.remediation).toMatchObject({ status: "awaiting_approval", proposedByKind: "api_key" });
    expect(await repo.listRemediationApprovals(h.db, ws, viaKey.remediation.id)).toEqual([]);
  });
});

describe("apply with verification", () => {
  it("plans, waits for a person, applies the approved plan, verifies on the live site and records every step", async () => {
    const { ws, owner, editor, site, root, server } = await setup();
    const ops = [
      { kind: "set-title", path: "/", value: "Fixture home, fixed" },
      { kind: "set-image-alt", path: "/", src: "/img/logo.svg", alt: "Logo" },
      { kind: "replace-link", path: "/", from: "/old-page", to: "/about" },
      // Only the start page: the fixture's robots.txt blocks every other page, and listing a blocked page in
      // the sitemap is a site-level regression since Phase E3 (see "site-level verification" below).
      { kind: "set-sitemap", urls: [`${server.url}/`] },
    ];
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(editor), { websiteId: site.id, ops, findings: ["a11y.img-alt-missing:x"] }, ctx());
    expect(r.edits.map((e) => e.label).sort()).toEqual(["index.html", "sitemap.xml"]);
    expect((await proposeRemediation(h.db, ws, editorPrincipal(editor), { websiteId: site.id, ops }, ctx())).existing).toBe(true);
    const notes = await repo.listNotifications(h.db, ws);
    expect(notes.some((n) => n.link === `/app/remediation/${r.id}` && n.kind === "approval")).toBe(true);
    // Nothing is written before approval.
    await drain();
    expect(await readFile(join(root, "index.html"), "utf8")).toContain("<title>Home</title>");
    await expect(approveRemediation(h.db, ws, owner, r.id, "0".repeat(64))).rejects.toMatchObject({ code: "conflict" });
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await drain();
    const done = await get(ws, r.id);
    expect(done.error).toBeNull();
    expect(done.status).toBe("applied");
    expect(done.verification).toMatchObject({ ok: true, differences: [], regressions: [], method: expect.stringMatching(/live re-fetch/) });
    expect((done.verification as { live: { resolved: Array<{ checkId: string }> } }).live.resolved.map((f) => f.checkId)).toContain("a11y.img-alt-missing");
    expect(done.snapshot).toEqual(r.edits.map((e) => ({ target: e.target, content: e.before })));
    expect(await readFile(join(root, "index.html"), "utf8")).toContain("<title>Fixture home, fixed</title>");
    expect(await trail(ws, r.id)).toEqual(["remediation.propose", "remediation.approve", "remediation.apply-start", "remediation.written", "remediation.verifying", "remediation.applied"]);
    expect(await budgetUsed(ws)).toBe(1);
    // A second approval of the same plan cannot run it again.
    await expect(approveRemediation(h.db, ws, owner, r.id, r.fingerprint)).rejects.toMatchObject({ code: "conflict" });
  });

  it("verifies a Next.js project by reading its source, and says the live site was not fetched", async () => {
    const { ws, owner, site, root } = await setup({ project: "nextjs-app", liveVerify: false });
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-meta-description", path: "/about", value: "About the fixture app" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await drain();
    expect(await get(ws, r.id)).toMatchObject({ status: "applied", verification: { ok: true, method: "adapter read-back (the live site was not fetched)" } });
    expect(await readFile(join(root, "app", "about", "page.tsx"), "utf8")).toContain(`export const metadata = { description: "About the fixture app" };`);
  });

  it("applies and rolls back on WordPress (mock), verified on the mock's public pages", async () => {
    const m: WordPressMock = await startWordPressMock();
    try {
      const s = await seedWorkspace(h);
      const owner: Person = { id: s.user.id, role: "owner", name: "Owner" };
      const ws = s.workspace.id;
      const c = await connectProvider({ db: h.db, workspaceId: ws, actorId: owner.id, secretKey: KEY }, "wordpress", { siteUrl: m.origin, username: WP_USER, appPassword: WP_APP_PASSWORD, allowPrivateNetwork: true });
      if (!c.ok) throw new Error(JSON.stringify(c.errors));
      const site = await createWebsite(h.db, ws, { projectId: s.project.id, url: `${m.origin}/`, allowPrivateNetwork: true });
      await saveSiteConnection(h.db, ws, owner, { websiteId: site.id, kind: "wordpress", integrationId: c.connection.id, liveVerify: true }, ctx());
      await repo.setBudgetLimit(h.db, ws, "remediations", 5);
      const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-meta-description", path: "/about/", value: "Who we are." }, { kind: "set-robots-meta", path: "/about/", value: "index, follow" }] }, ctx());
      await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
      await drain();
      expect((await get(ws, r.id)).error).toBeNull();
      const applied = await get(ws, r.id);
      expect(applied).toMatchObject({ status: "applied", verification: { ok: true } });
      // The page was noindex, so the audit had not checked it; what it finds now existed before the change.
      const live = (applied.verification as { live: { revealed: Array<{ checkId: string }>; introduced: unknown[] } }).live;
      expect(live.revealed.map((f) => f.checkId)).toContain("mobile.viewport-missing");
      expect(live.introduced).toEqual([]);
      expect(m.items.find((i) => i.id === 2)!.meta).toMatchObject({ _yoast_wpseo_metadesc: "Who we are.", "_yoast_wpseo_meta-robots-noindex": "2" });
      await requestRollback(h.db, ws, owner, r.id);
      await drain();
      expect(await get(ws, r.id)).toMatchObject({ status: "rolled_back" });
      expect(m.items.find((i) => i.id === 2)!.meta).toMatchObject({ _yoast_wpseo_metadesc: "", "_yoast_wpseo_meta-robots-noindex": "1" });
    } finally { await m.close(); }
  });
});

describe("approval gate", () => {
  it("refuses a plan changed after approval, an approval of another fingerprint, and a demoted approver", async () => {
    const { s, ws, owner, site, root, original } = await setup();
    const admin = await member(s, "admin");
    const propose = async (value: string) => (await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value }] }, ctx())).remediation;
    // 1. The stored edits are changed after approval (fingerprint left as it was).
    const a = await propose("Approved title");
    await approveRemediation(h.db, ws, owner, a.id, a.fingerprint);
    const evil = a.edits.map((e) => ({ ...e, after: e.after!.replace("Approved title", "Injected title") }));
    await h.db.update(repo.schema.remediations).set({ edits: evil }).where(eq(repo.schema.remediations.id, a.id));
    await drain();
    expect(await get(ws, a.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/does not match its fingerprint: nothing was written/) });
    // 2. Edits and fingerprint both replaced: no approval exists for the new fingerprint.
    const b = await propose("Second title");
    await approveRemediation(h.db, ws, owner, b.id, b.fingerprint);
    const other = await propose("Other title");
    await h.db.update(repo.schema.remediations).set({ edits: other.edits, ops: other.ops, fingerprint: other.fingerprint }).where(eq(repo.schema.remediations.id, b.id));
    await drain();
    expect(await get(ws, b.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/No valid approval/) });
    // 3. The approver is demoted before the job runs.
    const c = await propose("Third title");
    await approveRemediation(h.db, ws, admin, c.id, c.fingerprint);
    await h.db.update(repo.schema.memberships).set({ role: "editor" }).where(and(eq(repo.schema.memberships.workspaceId, ws), eq(repo.schema.memberships.userId, admin.id)));
    await drain();
    expect(await get(ws, c.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/No valid approval/) });
    expect(await hashTree(root)).toBe(original);
    expect(await trail(ws, a.id)).toContain("remediation.refused");
    expect(await budgetUsed(ws)).toBe(0);
    // Another workspace cannot approve or read it.
    const o = await seedWorkspace(h);
    expect(await repo.getRemediation(h.db, o.workspace.id, c.id)).toBeNull();
    expect(await repo.approveRemediationRecord(h.db, o.workspace.id, other.id, { kind: "person", id: o.user.id, name: "x", role: "owner" }, other.fingerprint)).toBeNull();
  });

  it("follows the policy: approval by default, auto-approval only by an explicit allow rule, deny rules and Observe deny", async () => {
    const { s, ws, owner, site, root } = await setup();
    await repo.setAutonomy(h.db, ws, "autonomous");
    const agent = { kind: "agent" as const, id: "seo-agent", agentType: "seo-agent" };
    const p1 = await proposeRemediation(h.db, ws, agent, { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Agent title" }] }, ctx());
    expect(p1.remediation.status).toBe("awaiting_approval");
    const [rule] = await h.db.insert(repo.schema.policyRules).values({ workspaceId: ws, actionType: "remediation.*", effect: "allow", maxRisk: "medium", description: "test: allow remediation" }).returning();
    const p2 = await proposeRemediation(h.db, ws, agent, { websiteId: site.id, ops: [{ kind: "set-title", path: "/about", value: "Auto title" }] }, ctx());
    expect(p2.remediation.status).toBe("approved");
    expect(await repo.listRemediationApprovals(h.db, ws, p2.remediation.id)).toEqual([expect.objectContaining({ kind: "policy", policyRuleId: rule!.id, fingerprint: p2.remediation.fingerprint })]);
    await drain();
    expect((await get(ws, p2.remediation.id)).status).toBe("applied");
    expect(await readFile(join(root, "about.html"), "utf8")).toContain("<title>Auto title</title>");
    // Removing the rule withdraws the approval of plans not yet applied.
    const p3 = await proposeRemediation(h.db, ws, agent, { websiteId: site.id, ops: [{ kind: "set-title", path: "/blog/", value: "Blog posts" }] }, ctx());
    expect(p3.remediation.status).toBe("approved");
    await h.db.delete(repo.schema.policyRules).where(eq(repo.schema.policyRules.id, rule!.id));
    await drain();
    expect(await get(ws, p3.remediation.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/No valid approval/) });
    await h.db.insert(repo.schema.policyRules).values({ workspaceId: ws, actionType: "remediation.apply", resource: `website:${site.id}`, effect: "deny", description: "test: deny" });
    expect((await proposeRemediation(h.db, ws, agent, { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Denied" }] }, ctx())).remediation.status).toBe("denied");
    await repo.setAutonomy(h.db, ws, "observe");
    expect((await proposeRemediation(h.db, ws, editorPrincipal({ id: s.user.id, role: "owner", name: "" }), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Observed" }] }, ctx())).remediation.status).toBe("denied");
  });
});

describe("budget, conflicts and failure injection", () => {
  it("writes nothing when the remediations budget is 0 (the default)", async () => {
    const { ws, owner, site, root, original } = await setup({ budget: 0 });
    expect((await repo.budgetsFor(h.db, (await seedWorkspace(h)).workspace.id)).find((b) => b.kind === "remediations")).toMatchObject({ limit: 0 });
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "No budget" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await drain();
    expect(await get(ws, r.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/budget/) });
    expect(await hashTree(root)).toBe(original);
  });

  it("refuses to write when the site changed after planning", async () => {
    const { ws, owner, site, root } = await setup();
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Planned" }, { kind: "set-title", path: "/about", value: "Planned" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await writeFile(join(root, "about.html"), "<html><head><title>Hand edit</title></head></html>");
    const snap = await hashTree(root);
    await drain();
    expect(await get(ws, r.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/changed since this plan was made \(about\.html\); nothing was written/) });
    expect(await hashTree(root)).toBe(snap);
    expect(await budgetUsed(ws)).toBe(0);
  });

  it("reverts partial writes when a write fails", async () => {
    const { ws, owner, site, root, original } = await setup({ kind: "faulty-static" });
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "One" }, { kind: "set-title", path: "/about", value: "Two" }, { kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    fault.failWriteAt = 2;
    await drain();
    expect(await get(ws, r.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/Writing failed after 2 of 3 changes: injected write fault\. The changes already made were reverted/) });
    expect(await hashTree(root)).toBe(original);
    expect(await budgetUsed(ws)).toBe(0);
  });

  it("rolls back automatically when the result differs from the plan", async () => {
    const { ws, owner, site, root, original } = await setup({ kind: "faulty-static", liveVerify: false });
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Will not show" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    fault.staleReadPage = true;
    await drain();
    const done = await get(ws, r.id);
    expect(done).toMatchObject({ status: "rolled_back", error: expect.stringMatching(/differs from the plan: \/ \(.*\): title is "stale title".*previous content was restored/) });
    expect(done.rolledBackAt).not.toBeNull();
    expect(await hashTree(root)).toBe(original);
    expect(await trail(ws, r.id)).toEqual(expect.arrayContaining(["remediation.written", "remediation.rolled-back"]));
    expect(await budgetUsed(ws)).toBe(0);
  });

  it("rolls back when the live site does not show the change (a stale copy is served)", async () => {
    const stale = await copyProject("static-site", join(base, "sites"));
    const { ws, owner, site, root, original } = await setup({ serve: stale });
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Only on disk" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await drain();
    expect(await get(ws, r.id)).toMatchObject({ status: "rolled_back", error: expect.stringMatching(/\(live\): title is "Home"/) });
    expect(await hashTree(root)).toBe(original);
  });

  it("rolls back when the change introduces a new problem on the affected page", async () => {
    const { ws, owner, site, root, original } = await setup();
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-robots-meta", path: "/", value: "noindex" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await drain();
    const done = await get(ws, r.id);
    expect(done).toMatchObject({ status: "rolled_back", error: expect.stringMatching(/introduced new problems: Start page is noindex/) });
    expect((done.verification as { regressions: Array<{ checkId: string }> }).regressions.map((x) => x.checkId)).toEqual(["indexability.homepage-noindex"]);
    expect(await hashTree(root)).toBe(original);
  });
});

describe("rollback, cancel and recovery", () => {
  it("rolls back an applied change on request, and refuses when the site changed since", async () => {
    const { ws, owner, editor, site, root, original } = await setup();
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Applied" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    await drain();
    expect((await get(ws, r.id)).status).toBe("applied");
    await expect(requestRollback(h.db, ws, editor, r.id)).rejects.toMatchObject({ code: "forbidden" });
    await requestRollback(h.db, ws, owner, r.id);
    await drain();
    expect((await get(ws, r.id)).status).toBe("rolled_back");
    expect(await hashTree(root)).toBe(original);
    // Applied again, then edited by hand: the rollback writes nothing.
    const { remediation: r2 } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Applied again" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r2.id, r2.fingerprint);
    await drain();
    const hand = (await readFile(join(root, "index.html"), "utf8")).replace("Applied again", "Hand edit");
    await writeFile(join(root, "index.html"), hand);
    await requestRollback(h.db, ws, owner, r2.id);
    await drain();
    expect(await get(ws, r2.id)).toMatchObject({ status: "applied", error: expect.stringMatching(/Rollback refused: the site changed/) });
    expect(await readFile(join(root, "index.html"), "utf8")).toBe(hand);
  });

  it("cancels before and during apply; a change cancelled while writing is reverted", async () => {
    const { ws, owner, editor, site, root, original } = await setup({ kind: "faulty-static" });
    const { remediation: a } = await proposeRemediation(h.db, ws, editorPrincipal(editor), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Cancelled" }] }, ctx());
    expect(await cancelRemediation(h.db, ws, editor, a.id)).toBe("cancelled");
    const { remediation: b } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Approved then cancelled" }] }, ctx());
    await approveRemediation(h.db, ws, owner, b.id, b.fingerprint);
    expect(await cancelRemediation(h.db, ws, owner, b.id)).toBe("cancelled");
    await drain();
    expect(await hashTree(root)).toBe(original);
    // Cancel while the job is writing: the worker sees the request at its next heartbeat.
    const { remediation: c } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Half" }, { kind: "set-title", path: "/about", value: "Half" }] }, ctx());
    await approveRemediation(h.db, ws, owner, c.id, c.fingerprint);
    fault.onWrite = async (i) => {
      if (i !== 0) return;
      expect(await cancelRemediation(h.db, ws, owner, c.id)).toBe("requested");
      await new Promise((r) => setTimeout(r, 800));
    };
    await runOnce(h.db, "cancel-worker", 900);
    expect(await get(ws, c.id)).toMatchObject({ status: "cancelled", error: expect.stringMatching(/Cancelled while writing\. Nothing remains changed/) });
    expect(await hashTree(root)).toBe(original);
  });

  it("resumes an interrupted attempt: restores a half-written site, or verifies a fully written one", async () => {
    const { ws, owner, site, root, original } = await setup();
    const ops = [{ kind: "set-title", path: "/", value: "Interrupted" }, { kind: "set-title", path: "/about", value: "Interrupted" }];
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops }, ctx());
    await approveRemediation(h.db, ws, owner, r.id, r.fingerprint);
    // Simulate a worker that passed the gate, wrote one file and died.
    await repo.claimRemediationForApply(h.db, ws, r.id, ["owner", "admin"], () => r.fingerprint);
    await repo.consumeBudget(h.db, ws, "remediations", 1);
    await writeFile(join(root, r.edits[0]!.label), r.edits[0]!.after!);
    await drain();
    expect(await get(ws, r.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/stopped part-way\. The previous content was restored/) });
    expect(await hashTree(root)).toBe(original);
    expect(await budgetUsed(ws)).toBe(0);
    // All files written before the crash: the next attempt verifies and completes.
    const { remediation: r2 } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Written before crash" }] }, ctx());
    await approveRemediation(h.db, ws, owner, r2.id, r2.fingerprint);
    await repo.claimRemediationForApply(h.db, ws, r2.id, ["owner", "admin"], () => r2.fingerprint);
    await repo.consumeBudget(h.db, ws, "remediations", 1);
    for (const e of r2.edits) await writeFile(join(root, e.label), e.after!);
    await drain();
    expect(await get(ws, r2.id)).toMatchObject({ status: "applied" });
  });

  it("refuses ops that cannot be changed and stores the reasons", async () => {
    const { ws, owner, site } = await setup({ project: "nextjs-app", liveVerify: false });
    await expect(proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-image-alt", path: "/", src: "/logo.png", alt: "x" }] }, ctx())).rejects.toThrow(/Nothing can be changed: .*JSX/);
    const { remediation: r } = await proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "set-title", path: "/about", value: "About" }, { kind: "set-title", path: "/pricing", value: "x" }] }, ctx());
    expect(r.refused).toEqual([{ op: { kind: "set-title", path: "/pricing", value: "x" }, reason: expect.stringMatching(/generateMetadata/) }]);
    await expect(proposeRemediation(h.db, ws, editorPrincipal(owner), { websiteId: site.id, ops: [{ kind: "write-file", path: "/x" }] }, ctx())).rejects.toBeInstanceOf(RemediationError);
  });
});
