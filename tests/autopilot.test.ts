import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as repo from "@sitesense/database";
import { eq } from "drizzle-orm";
import { actionJobKey, approve, cancel, canTransition, executeAction, FAILURE_MEMORY_LIMIT, propose, runOnce, scoreFinding, score, tick } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "./helpers";
import { startFixtureSite } from "./fixtures/site";

let h: Awaited<ReturnType<typeof freshDb>>;
let site: Awaited<ReturnType<typeof startFixtureSite>>;
beforeAll(async () => { h = await freshDb(); site = await startFixtureSite(); });
afterAll(async () => { await h.close(); await site.close(); });

const owner = (id: string) => ({ kind: "user" as const, id, role: "owner" as const });
const drain = async () => { while (await runOnce(h.db, "test-worker", 60_000)); };

describe("lifecycle & scoring", () => {
  it("rejects illegal transitions", () => {
    expect(canTransition("awaiting_approval", "running")).toBe(false);
    expect(canTransition("succeeded", "queued")).toBe(false);
    expect(canTransition("verifying", "succeeded")).toBe(true);
  });
  it("withholds scores when evidence is insufficient", () => {
    expect(score({ impact: 1, confidence: 1, cost: 0, timeToResult: 0, resourceUse: 0, risk: 0, relevance: 1, strategicPriority: 1, evidenceQuality: 0.1 }).status).toBe("insufficient_evidence");
    const crit = scoreFinding({ severity: "critical", category: "indexability", affectedUrls: ["a"] });
    const low = scoreFinding({ severity: "low", category: "content", affectedUrls: ["a"] });
    expect(crit.status === "scored" && low.status === "scored" && crit.value > low.value).toBe(true);
  });
});

describe("AutoPilot end to end", () => {
  it("crawls, audits and analyses a website through policy -> queue -> worker -> verification", async () => {
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: site.origin + "/", allowPrivateNetwork: true, crawlDelayMs: 0 });
    // Remove the default crawl rule: an agent-initiated crawl with no granting rule needs approval.
    for (const r of await repo.policyRulesFor(h.db, s.workspace.id)) if (r.scope.actionType === "crawl.*") await repo.deletePolicyRule(h.db, s.workspace.id, r.id);
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "agent", principal: { kind: "agent", id: "obs", agentType: "observation" } });
    expect(a.status).toBe("awaiting_approval");
    expect(await repo.listNotifications(h.db, s.workspace.id)).toHaveLength(1);
    await approve(h.db, s.workspace.id, a.id, owner(s.user.id));
    await drain();
    const done = (await repo.getAction(h.db, s.workspace.id, a.id))!;
    expect(done.status).toBe("succeeded");
    const crawlId = (done.result as { crawlId: string }).crawlId;
    const crawl = (await repo.getCrawl(h.db, s.workspace.id, crawlId))!;
    expect(crawl.status).toBe("succeeded");
    expect(crawl.pagesCrawled).toBeGreaterThan(8);
    const findings = await repo.listFindings(h.db, s.workspace.id, crawlId);
    expect(findings.map((f) => f.checkId)).toContain("links.broken-internal");
    expect(findings.every((f) => f.state === "new")).toBe(true);
    const clusters = await repo.listClusters(h.db, s.workspace.id, crawlId);
    expect(clusters.some((c) => c.urls.some((u) => u.endsWith("/blog/a")) && c.urls.some((u) => u.endsWith("/blog/c")))).toBe(true);
    const events = await repo.actionEventsFor(h.db, s.workspace.id, a.id);
    expect(events.map((e) => e.toStatus)).toEqual(["awaiting_approval", "approved", "queued", "running", "verifying", "succeeded"]);
    // Budget was charged with the real page count.
    expect((await repo.budgetsFor(h.db, s.workspace.id)).find((b) => b.kind === "crawl_pages")!.used).toBe(crawl.pagesCrawled);

    // A second crawl, started directly by a person (itself the authorization for a read-only crawl), marks findings as persisting.
    const b = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: owner(s.user.id) });
    expect(b.status).toBe("queued");
    await drain();
    const second = (await repo.getAction(h.db, s.workspace.id, b.id))!;
    const f2 = await repo.listFindings(h.db, s.workspace.id, (second.result as { crawlId: string }).crawlId);
    expect(f2.filter((f) => f.state === "persisting").length).toBe(findings.length);
  });

  it("denies under Observe, marks unknown operations unsupported, and checks roles", async () => {
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://example.invalid/" });
    expect((await propose(h.db, { workspaceId: s.workspace.id, operation: "site.delete-everything", input: {}, trigger: "agent", principal: { kind: "agent", id: "x", agentType: "rogue" } })).status).toBe("unsupported");
    const viewer = { kind: "user" as const, id: s.user.id, role: "viewer" as const };
    expect((await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: viewer })).status).toBe("cancelled");
    const pending = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: owner(s.user.id) });
    await expect(approve(h.db, s.workspace.id, pending.id, { kind: "agent", id: "a", agentType: "x" })).rejects.toThrow();
    await expect(approve(h.db, s.workspace.id, pending.id, viewer)).rejects.toThrow();
    await cancel(h.db, s.workspace.id, pending.id, owner(s.user.id));
    expect((await repo.getAction(h.db, s.workspace.id, pending.id))!.status).toBe("cancelled");
  });

  it("denies when the crawl budget cannot cover the planned crawl", async () => {
    const s = await seedWorkspace(h);
    await repo.setBudgetLimit(h.db, s.workspace.id, "crawl_pages", 10);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://example.invalid/", crawlMaxPages: 50 });
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: owner(s.user.id) });
    expect(a.status).toBe("cancelled");
    expect(JSON.stringify(a.authorization)).toMatch(/Budget crawl_pages/);
  });

  it("retries failures within bounds and Growth Memory withdraws autonomy after repeated failures", async () => {
    const s = await seedWorkspace(h);
    await repo.setAutonomy(h.db, s.workspace.id, "autonomous");
    // Private host without opt-in: every attempt fails (SSRF guard), deterministically.
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: site.origin + "/", crawlDelayMs: 0 });
    for (let i = 0; i < FAILURE_MEMORY_LIMIT; i++) {
      const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "schedule", principal: { kind: "agent", id: "obs", agentType: "observation" } });
      expect(a.status).toBe("queued");
      for (let attempt = 0; attempt < 3; attempt++) {
        await h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) });
        await drain();
      }
      expect((await repo.getAction(h.db, s.workspace.id, a.id))!.status).toBe("failed");
    }
    const dead = (await repo.listJobs(h.db, s.workspace.id)).filter((j) => j.status === "dead");
    expect(dead.length).toBe(FAILURE_MEMORY_LIMIT);
    expect(dead.every((j) => j.attempts === 3)).toBe(true);
    const next = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "schedule", principal: { kind: "agent", id: "obs", agentType: "observation" } });
    expect(next.status).toBe("awaiting_approval");
    expect(JSON.stringify(next.authorization)).toMatch(/Growth Memory/);
  });

  it("recovers an action left running by a crashed worker", async () => {
    const s = await seedWorkspace(h);
    await repo.setAutonomy(h.db, s.workspace.id, "autonomous");
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: site.origin + "/", allowPrivateNetwork: true, crawlDelayMs: 0 });
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: owner(s.user.id) });
    // Simulate a crash mid-execution: action stuck in running, job lease expired.
    await repo.updateActionStatus(h.db, s.workspace.id, a.id, "queued", "running", "simulated crash");
    await repo.claimJob(h.db, "dead-worker", 1);
    await new Promise((r) => setTimeout(r, 20));
    await drain();
    expect((await repo.getAction(h.db, s.workspace.id, a.id))!.status).toBe("succeeded");
    const events = (await repo.actionEventsFor(h.db, s.workspace.id, a.id)).map((e) => e.message);
    expect(events).toContain("Recovered after interrupted attempt");
  });

  it("cancels a running crawl cooperatively through its worker", async () => {
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: site.origin + "/", allowPrivateNetwork: true, crawlDelayMs: 400 });
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: owner(s.user.id) });
    const running = runOnce(h.db, "cancel-worker", 600);
    for (let i = 0; i < 100 && (await repo.getAction(h.db, s.workspace.id, a.id))!.status !== "running"; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await cancel(h.db, s.workspace.id, a.id, owner(s.user.id))).toBe("requested");
    const r = await running;
    expect(r && !r.ok && r.outcome).toBe("cancelled");
    expect((await repo.getAction(h.db, s.workspace.id, a.id))!.status).toBe("cancelled");
    // One job per action, however often it is queued.
    const jobs = (await repo.listJobs(h.db, s.workspace.id)).filter((j) => (j.payload as { actionId?: string }).actionId === a.id);
    expect(jobs.map((j) => j.status)).toEqual(["cancelled"]);
  });

  it("settles an action whose worker died on the final attempt", async () => {
    const s = await seedWorkspace(h);
    const w = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: site.origin + "/", allowPrivateNetwork: true, crawlDelayMs: 0 });
    const a = await propose(h.db, { workspaceId: s.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: owner(s.user.id) });
    const queued = await repo.findJobByIdempotencyKey(h.db, s.workspace.id, actionJobKey(a.id));
    await h.db.update(repo.schema.jobs).set({ maxAttempts: 1 }).where(eq(repo.schema.jobs.id, queued!.id));
    const job = await repo.claimJob(h.db, "doomed-worker", 1, ["action.execute"]);
    expect((job!.payload as { actionId: string }).actionId).toBe(a.id);
    await repo.updateActionStatus(h.db, s.workspace.id, a.id, "queued", "running", "simulated crash");
    await new Promise((r) => setTimeout(r, 20));
    expect(await runOnce(h.db, "survivor", 60_000)).toBeNull();
    expect((await repo.getAction(h.db, s.workspace.id, a.id))!.status).toBe("failed");
    expect((await repo.getJob(h.db, s.workspace.id, job!.id))!.status).toBe("dead");
  });

  it("Observation Agent schedules due recrawls once", async () => {
    const s = await seedWorkspace(h);
    await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: "https://scheduled.invalid/", recrawlIntervalHours: 24 });
    const first = await tick(h.db);
    const mine = (await repo.listActions(h.db, s.workspace.id)).filter((x) => x.trigger === "schedule");
    expect(mine.length).toBe(1);
    expect(first).toContain(mine[0]!.id);
    await tick(h.db);
    expect((await repo.listActions(h.db, s.workspace.id)).filter((x) => x.trigger === "schedule").length).toBe(1);
  });
});
