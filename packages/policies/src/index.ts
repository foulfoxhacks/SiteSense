/**
 * SiteSense policy engine.
 *
 * Decides, for a proposed action, whether it may run automatically, needs
 * human approval, or is denied. Rules are scoped (workspace > project >
 * integration > actionType > resource); the most specific matching rule wins,
 * and among equally specific rules "deny" beats "require_approval" beats "allow".
 *
 * Invariants enforced here (and tested):
 *  - With no matching rule the default is NOT allow: Observe-level autonomy denies
 *    any write, Assist requires approval, only explicit rules grant autonomy.
 *  - Agents can never modify policies or roles (see `canModifyPolicies`).
 *  - Risk above a rule's `maxRisk` escalates to approval.
 *  - Spending beyond the remaining budget is denied.
 */

export const AUTONOMY_LEVELS = ["observe", "assist", "autonomous", "research"] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export const RISK_LEVELS = ["none", "low", "medium", "high", "critical"] as const;
export type Risk = (typeof RISK_LEVELS)[number];
const riskRank = (r: Risk) => RISK_LEVELS.indexOf(r);

export type Effect = "allow" | "require_approval" | "deny";

export interface PolicyScope {
  workspaceId: string;
  projectId?: string;
  integration?: string;
  actionType?: string;
  resource?: string;
}

export interface PolicyRule {
  id: string;
  scope: PolicyScope;
  effect: Effect;
  /** Highest risk this rule may auto-allow. Higher risk escalates to approval. */
  maxRisk?: Risk;
  description?: string;
}

export interface ActionRequest {
  workspaceId: string;
  projectId?: string;
  integration?: string;
  actionType: string;
  resource?: string;
  risk: Risk;
  /** Does the action change external state? Read-only actions are allowed under every level. */
  mutates: boolean;
  /** Execution in an isolated sandbox / digital twin (Research level). */
  isolated?: boolean;
  estimatedCost?: Partial<Record<BudgetKind, number>>;
  principal: Principal;
}

export type Principal =
  | { kind: "user"; id: string; role: Role }
  | { kind: "agent"; id: string; agentType: string }
  | { kind: "api_key"; id: string; scopes: string[] };

export const ROLES = ["owner", "admin", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export type BudgetKind = "crawl_pages" | "ai_tokens" | "ai_cost_cents" | "api_calls" | "publish_posts" | "experiments" | "render_pages" | "remediations";

export interface BudgetState {
  kind: BudgetKind;
  limit: number;
  used: number;
}

export interface PolicyContext {
  autonomy: AutonomyLevel;
  rules: PolicyRule[];
  budgets: BudgetState[];
}

export interface PolicyDecision {
  effect: Effect;
  reasons: string[];
  matchedRuleId?: string;
}

function specificity(scope: PolicyScope): number {
  return (scope.projectId ? 1 : 0) + (scope.integration ? 2 : 0) + (scope.actionType ? 4 : 0) + (scope.resource ? 8 : 0);
}

function matches(scope: PolicyScope, req: ActionRequest): boolean {
  if (scope.workspaceId !== req.workspaceId) return false;
  if (scope.projectId && scope.projectId !== req.projectId) return false;
  if (scope.integration && scope.integration !== req.integration) return false;
  if (scope.actionType && !globMatch(scope.actionType, req.actionType)) return false;
  if (scope.resource && (!req.resource || !globMatch(scope.resource, req.resource))) return false;
  return true;
}

/** Simple glob: "*" matches any run of characters. */
export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
  return re.test(value);
}

const effectRank: Record<Effect, number> = { allow: 0, require_approval: 1, deny: 2 };

export function evaluate(req: ActionRequest, ctx: PolicyContext): PolicyDecision {
  const reasons: string[] = [];

  // Budgets are checked for every action, read-only included.
  for (const [kind, cost] of Object.entries(req.estimatedCost ?? {}) as Array<[BudgetKind, number]>) {
    const b = ctx.budgets.find((x) => x.kind === kind);
    if (b && b.used + cost > b.limit) {
      return { effect: "deny", reasons: [`Budget ${kind} exhausted: ${b.used}+${cost} > ${b.limit}`] };
    }
  }

  // Policy and permission changes are never available to agents or API keys.
  if (req.actionType.startsWith("policy.") || req.actionType.startsWith("rbac.")) {
    if (!canModifyPolicies(req.principal)) {
      return { effect: "deny", reasons: ["Only owners and admins may change policies or roles"] };
    }
    return { effect: "allow", reasons: ["Administrator policy change"] };
  }

  if (!req.mutates) return { effect: "allow", reasons: ["Read-only action"] };

  // Most specific matching rule; ties broken towards the stricter effect.
  const candidates = ctx.rules.filter((r) => matches(r.scope, req));
  candidates.sort((a, b) => specificity(b.scope) - specificity(a.scope) || effectRank[b.effect] - effectRank[a.effect]);
  const rule = candidates[0];

  let effect: Effect;
  if (ctx.autonomy === "observe") {
    effect = "deny";
    reasons.push("Workspace autonomy is Observe: no state-changing actions");
  } else if (ctx.autonomy === "research" && !req.isolated) {
    effect = "deny";
    reasons.push("Research autonomy only permits isolated (sandboxed) execution");
  } else if (!rule) {
    effect = "require_approval";
    reasons.push("No policy rule grants this action; approval required");
  } else {
    effect = rule.effect;
    reasons.push(`Rule ${rule.id}: ${rule.effect}`);
    if (ctx.autonomy === "assist" && effect === "allow") {
      effect = "require_approval";
      reasons.push("Assist autonomy: all changes require approval");
    }
    if (effect === "allow" && riskRank(req.risk) > riskRank(rule.maxRisk ?? "low")) {
      effect = "require_approval";
      reasons.push(`Risk ${req.risk} exceeds rule maximum ${rule.maxRisk ?? "low"}`);
    }
  }
  if (req.risk === "critical" && effect === "allow") {
    effect = "require_approval";
    reasons.push("Critical-risk actions always require approval");
  }
  return { effect, reasons, matchedRuleId: rule?.id };
}

export function canModifyPolicies(p: Principal): boolean {
  return p.kind === "user" && (p.role === "owner" || p.role === "admin");
}

// ---------------------------------------------------------------------------
// RBAC
// ---------------------------------------------------------------------------

export const PERMISSIONS = [
  "project.read", "project.write", "crawl.run", "audit.read", "action.approve",
  "action.execute", "integration.manage", "policy.manage", "user.manage", "apikey.manage", "report.export",
  /** Approve a social post for publishing (PublishPilot). Owners and admins only; never API keys or agents. */
  "post.publish",
  /** Approve, reject or roll back a change to a website (remediation). Owners and admins only; never API keys or agents. */
  "remediation.approve",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: PERMISSIONS,
  editor: ["project.read", "project.write", "crawl.run", "audit.read", "action.approve", "action.execute", "report.export"],
  viewer: ["project.read", "audit.read", "report.export"],
};

export function roleHas(role: Role, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(perm);
}

/** API key scopes are a subset of permissions; a key can never exceed its creator's role. */
export function principalHas(p: Principal, perm: Permission): boolean {
  if (p.kind === "user") return roleHas(p.role, perm);
  if (p.kind === "api_key") return p.scopes.includes(perm) && perm !== "policy.manage" && perm !== "user.manage" && perm !== "post.publish" && perm !== "remediation.approve";
  // Agents get only operational permissions, never management ones.
  return ["project.read", "audit.read", "crawl.run", "action.execute"].includes(perm);
}
