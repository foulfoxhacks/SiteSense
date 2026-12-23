import { describe, expect, it } from "vitest";
import { evaluate, principalHas, type ActionRequest, type PolicyContext } from "../src";

const agent = { kind: "agent", id: "agent-1", agentType: "seo-audit" } as const;
const base: ActionRequest = { workspaceId: "w1", projectId: "p1", actionType: "site.fix-meta", risk: "low", mutates: true, principal: agent };
const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => ({ autonomy: "autonomous", rules: [], budgets: [], ...over });

describe("policy engine", () => {
  it("allows read-only actions at every autonomy level", () => {
    for (const autonomy of ["observe", "assist", "autonomous", "research"] as const) expect(evaluate({ ...base, mutates: false }, ctx({ autonomy })).effect).toBe("allow");
  });
  it("denies writes under Observe and non-isolated writes under Research", () => {
    expect(evaluate(base, ctx({ autonomy: "observe", rules: [{ id: "r", scope: { workspaceId: "w1" }, effect: "allow" }] })).effect).toBe("deny");
    expect(evaluate(base, ctx({ autonomy: "research" })).effect).toBe("deny");
  });
  it("requires approval by default and under Assist", () => {
    expect(evaluate(base, ctx()).effect).toBe("require_approval");
    expect(evaluate(base, ctx({ autonomy: "assist", rules: [{ id: "r", scope: { workspaceId: "w1" }, effect: "allow" }] })).effect).toBe("require_approval");
  });
  it("applies most-specific rule, deny wins ties, and risk caps", () => {
    const rules = [
      { id: "ws", scope: { workspaceId: "w1" }, effect: "allow" as const, maxRisk: "medium" as const },
      { id: "type", scope: { workspaceId: "w1", actionType: "site.*" }, effect: "deny" as const },
      { id: "type2", scope: { workspaceId: "w1", actionType: "site.*" }, effect: "allow" as const },
    ];
    expect(evaluate(base, ctx({ rules })).matchedRuleId).toBe("type");
    expect(evaluate({ ...base, actionType: "crawl.schedule" }, ctx({ rules })).effect).toBe("allow");
    expect(evaluate({ ...base, actionType: "crawl.schedule", risk: "high" }, ctx({ rules })).effect).toBe("require_approval");
    expect(evaluate({ ...base, actionType: "crawl.schedule", risk: "critical" }, ctx({ rules: [{ id: "x", scope: { workspaceId: "w1" }, effect: "allow", maxRisk: "critical" }] })).effect).toBe("require_approval");
  });
  it("isolates workspaces", () => {
    expect(evaluate({ ...base, workspaceId: "w2" }, ctx({ rules: [{ id: "r", scope: { workspaceId: "w1" }, effect: "allow" }] })).effect).toBe("require_approval");
  });
  it("never lets agents or API keys change policies (no self-escalation)", () => {
    expect(evaluate({ ...base, actionType: "policy.update" }, ctx({ rules: [{ id: "r", scope: { workspaceId: "w1" }, effect: "allow", maxRisk: "critical" }] })).effect).toBe("deny");
    expect(evaluate({ ...base, actionType: "rbac.grant", principal: { kind: "api_key", id: "k", scopes: ["policy.manage"] } }, ctx()).effect).toBe("deny");
    expect(evaluate({ ...base, actionType: "policy.update", principal: { kind: "user", id: "u", role: "admin" } }, ctx()).effect).toBe("allow");
    expect(principalHas(agent, "policy.manage")).toBe(false);
    expect(principalHas({ kind: "api_key", id: "k", scopes: ["user.manage"] }, "user.manage")).toBe(false);
    expect(principalHas({ kind: "user", id: "u", role: "viewer" }, "crawl.run")).toBe(false);
  });
  it("denies actions that would exceed a budget", () => {
    const d = evaluate({ ...base, mutates: false, estimatedCost: { crawl_pages: 50 } }, ctx({ budgets: [{ kind: "crawl_pages", limit: 100, used: 60 }] }));
    expect(d.effect).toBe("deny");
    expect(d.reasons[0]).toMatch(/Budget/);
  });
});
