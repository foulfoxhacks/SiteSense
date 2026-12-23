/**
 * AutoPilot controller: propose -> authorize -> queue -> execute -> verify.
 * Every step is persisted (actions + action_events) so state survives restarts,
 * and every transition is checked against the lifecycle and policy engine.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { evaluate, principalHas, type Principal } from "@sitesense/policies";
import { assertTransition, canTransition, type ActionStatus } from "./lifecycle";
import { OPERATIONS, type Operation } from "./operations";
import { scheduleSearchConsoleSyncs } from "./rank-ops";
import { scheduleGithubCollections } from "./github-ops";

export interface ProposeInput {
  workspaceId: string;
  projectId?: string;
  operation: string;
  input: unknown;
  trigger: string;
  principal: Principal;
  evidence?: string[];
}

/** Growth Memory threshold: after this many consecutive failures, autonomy is withdrawn for that action. */
export const FAILURE_MEMORY_LIMIT = 3;

function memoryKey(op: string, targets: string[]) {
  return `${op}|${[...targets].sort().join(",")}`;
}

export async function propose(db: Db, p: ProposeInput) {
  const op = OPERATIONS[p.operation] as Operation<unknown, Record<string, unknown>> | undefined;
  const ws = await repo.getWorkspace(db, p.workspaceId);
  if (!ws) throw new Error("Workspace not found");
  if (!op) {
    return repo.insertAction(db, {
      workspaceId: p.workspaceId, projectId: p.projectId, agent: p.principal.kind === "agent" ? p.principal.agentType : "user", actionType: p.operation,
      trigger: p.trigger, title: `Unsupported operation ${p.operation}`, status: "unsupported", risk: "none", mutates: false, targets: [], input: p.input ?? {},
      expectedResult: "n/a", verification: {}, retryPolicy: {}, memoryKey: memoryKey(p.operation, []),
      authorization: { effect: "deny", reasons: ["No typed operation is registered for this action type"] },
    });
  }
  const input = op.validate(p.input);
  const targets = op.targets(input);
  const key = memoryKey(op.type, targets);
  const cost = await op.cost(db, p.workspaceId, input);
  const decision = evaluate(
    { workspaceId: p.workspaceId, projectId: p.projectId, actionType: op.type, risk: op.risk, mutates: op.mutates, estimatedCost: cost, principal: p.principal },
    { autonomy: ws.autonomy, rules: await repo.policyRulesFor(db, p.workspaceId), budgets: await repo.budgetsFor(db, p.workspaceId) },
  );
  // Reading is permitted at every autonomy level, but agent-initiated work still needs an explicit
  // rule (default: crawl.* / audit.* allowed at low risk) so agents cannot schedule unbounded work.
  if (p.principal.kind === "agent" && !op.mutates && decision.effect === "allow") {
    const ruled = evaluate(
      { workspaceId: p.workspaceId, projectId: p.projectId, actionType: op.type, risk: op.risk, mutates: true, estimatedCost: cost, principal: p.principal },
      { autonomy: "autonomous", rules: await repo.policyRulesFor(db, p.workspaceId), budgets: await repo.budgetsFor(db, p.workspaceId) },
    );
    decision.effect = ruled.effect;
    decision.reasons.push(...ruled.reasons.map((r) => `agent-initiated: ${r}`));
  }
  if (p.principal.kind === "user" && !principalHas(p.principal, "action.execute")) {
    decision.effect = "deny";
    decision.reasons.push(`Role ${p.principal.role} may not execute actions`);
  }

  // Growth Memory: repeated failures withdraw autonomy for this exact action.
  const history = await repo.actionHistory(db, p.workspaceId, key);
  const recentFailures = history.slice(0, FAILURE_MEMORY_LIMIT).filter((h) => h.status === "failed").length;
  if (decision.effect === "allow" && recentFailures >= FAILURE_MEMORY_LIMIT) {
    decision.effect = "require_approval";
    decision.reasons.push(`Growth Memory: last ${FAILURE_MEMORY_LIMIT} attempts failed; human review required`);
  }

  const status: ActionStatus = decision.effect === "deny" ? "cancelled" : decision.effect === "require_approval" ? "awaiting_approval" : "proposed";
  const action = await repo.insertAction(db, {
    workspaceId: p.workspaceId, projectId: p.projectId, agent: op.agent, actionType: op.type, trigger: p.trigger, title: op.title(input), status,
    risk: op.risk, mutates: op.mutates, targets, input, inputEvidence: p.evidence ?? [], expectedResult: op.expectedResult,
    verification: { method: `${op.type}.verify` }, authorization: { ...decision, principal: p.principal, at: new Date().toISOString() },
    budget: cost, retryPolicy: { maxAttempts: 3, backoff: "exponential" }, memoryKey: key,
  });
  if (status === "awaiting_approval") {
    await repo.notify(db, p.workspaceId, { kind: "approval", severity: "medium", title: `Approval needed: ${action.title}`, body: decision.reasons.join("; "), link: `/app/automation/approvals`, dedupeKey: `approval:${action.id}` });
  }
  if (status === "proposed") {
    await transition(db, p.workspaceId, action.id, "proposed", "approved", "Authorized by policy");
    await queue(db, p.workspaceId, action.id, "approved");
  }
  await repo.audit(db, { workspaceId: p.workspaceId, actorKind: p.principal.kind, actorId: p.principal.id, action: "action.propose", target: action.id, data: { op: op.type, effect: decision.effect } });
  return (await repo.getAction(db, p.workspaceId, action.id))!;
}

async function transition(db: Db, ws: string, id: string, from: ActionStatus, to: ActionStatus, message: string, patch: Parameters<typeof repo.updateActionStatus>[6] = {}, data?: unknown) {
  assertTransition(from, to);
  const ok = await repo.updateActionStatus(db, ws, id, from, to, message, patch, data);
  if (!ok) throw new Error(`Action ${id} was not in status ${from}`);
}

/** The single job that executes an action (idempotency key) — re-queuing never creates a second one. */
export const actionJobKey = (actionId: string) => `action:${actionId}`;

async function queue(db: Db, ws: string, id: string, from: ActionStatus) {
  const a = await repo.getAction(db, ws, id);
  await transition(db, ws, id, from, "queued", "Queued for execution");
  // Actions on the same target (e.g. one website) never run concurrently, whichever worker claims them.
  const target = a?.targets[0];
  const op = a ? (OPERATIONS[a.actionType] as Operation<unknown, Record<string, unknown>> | undefined) : undefined;
  const rate = a && op?.rate ? op.rate(a.input) : undefined;
  await repo.enqueueJob(db, ws, "action.execute", { actionId: id }, {
    maxAttempts: 3, idempotencyKey: actionJobKey(id), concurrencyKey: target ? `target:${ws}:${target}` : undefined, concurrencyLimit: 1,
    ...(rate ? { rateKey: rate.key, rateLimit: rate.limit, ratePeriodMs: rate.periodMs } : {}),
  });
}

export async function approve(db: Db, workspaceId: string, actionId: string, principal: Principal) {
  if (!principalHas(principal, "action.approve")) throw new Error("Not permitted to approve actions");
  if (principal.kind !== "user") throw new Error("Only people can approve actions");
  const a = await repo.getAction(db, workspaceId, actionId);
  if (!a) throw new Error("Action not found");
  await transition(db, workspaceId, actionId, a.status as ActionStatus, "approved", `Approved by user ${principal.id}`, { approvedBy: principal.id });
  await queue(db, workspaceId, actionId, "approved");
  await repo.audit(db, { workspaceId, actorKind: "user", actorId: principal.id, action: "action.approve", target: actionId });
}

export async function cancel(db: Db, workspaceId: string, actionId: string, principal: Principal) {
  if (!principalHas(principal, "action.approve")) throw new Error("Not permitted to cancel actions");
  const a = await repo.getAction(db, workspaceId, actionId);
  if (!a) throw new Error("Action not found");
  const job = await repo.findJobByIdempotencyKey(db, workspaceId, actionJobKey(actionId));
  if (a.status === "running" || a.status === "verifying") {
    // The worker owns the action while it runs: request cancellation and let it settle the action.
    const r = job ? await repo.cancelJob(db, workspaceId, job.id) : "not-cancellable";
    if (r !== "requested") throw new Error(`Action is ${a.status} and its job cannot be cancelled`);
    await repo.audit(db, { workspaceId, actorKind: principal.kind, actorId: principal.id, action: "action.cancel-requested", target: actionId });
    return "requested" as const;
  }
  await transition(db, workspaceId, actionId, a.status as ActionStatus, "cancelled", `Cancelled by ${principal.kind} ${principal.id}`);
  if (job) await repo.cancelJob(db, workspaceId, job.id);
  await repo.audit(db, { workspaceId, actorKind: principal.kind, actorId: principal.id, action: "action.cancel", target: actionId });
  return "cancelled" as const;
}

/**
 * Settles an action whose job ended without the action reaching a final state: dead-lettered
 * after the worker crashed on the last attempt, or cancelled while running.
 */
export async function settleAbandonedAction(db: Db, workspaceId: string, actionId: string, jobStatus: "dead" | "cancelled") {
  const a = await repo.getAction(db, workspaceId, actionId);
  if (!a) return;
  const from = a.status as ActionStatus;
  if (jobStatus === "cancelled") {
    if (from === "verifying") await transition(db, workspaceId, actionId, from, "failed", "Cancelled during verification; result not verified");
    else if (canTransition(from, "cancelled")) await transition(db, workspaceId, actionId, from, "cancelled", "Cancelled while running");
    return;
  }
  if (from === "running" || from === "verifying" || from === "queued") {
    if (from === "queued") await transition(db, workspaceId, actionId, "queued", "running", "Settling abandoned job");
    await transition(db, workspaceId, actionId, from === "verifying" ? "verifying" : "running", "failed", "Failed: the worker stopped responding on the final attempt");
    await repo.notify(db, workspaceId, { kind: "action", severity: "high", title: `${a.title} failed`, body: "The worker stopped responding on the final attempt.", link: `/app/automation/${actionId}`, dedupeKey: `action-failed:${actionId}` });
  }
}

/**
 * Executes one queued action (called by the worker for an `action.execute` job).
 * Throws on failure so the job queue applies its bounded retry policy; on the
 * final attempt the action is marked failed.
 */
export async function executeAction(db: Db, workspaceId: string, actionId: string, job: { attempts: number; maxAttempts: number }, hooks: { signal?: AbortSignal; heartbeat?: () => Promise<void> } = {}) {
  const a = await repo.getAction(db, workspaceId, actionId);
  if (!a) throw new Error("Action not found");
  if (a.status === "cancelled" || a.status === "succeeded") return { skipped: a.status };
  const op = OPERATIONS[a.actionType];
  if (!op) throw new Error(`No operation ${a.actionType}`);
  // A crashed previous attempt may have left the action running; return it to queued first.
  if (a.status === "running") await transition(db, workspaceId, actionId, "running", "queued", "Recovered after interrupted attempt");
  if (a.status === "failed") await transition(db, workspaceId, actionId, "failed", "queued", "Retrying");
  await transition(db, workspaceId, actionId, "queued", "running", `Attempt ${job.attempts} of ${job.maxAttempts}`, { attempts: job.attempts });
  let progress = (a.result as Record<string, unknown> | null) ?? {};
  const ctx = {
    db, workspaceId, actionId, signal: hooks.signal, heartbeat: hooks.heartbeat, previousResult: progress,
    saveProgress: async (partial: Record<string, unknown>) => {
      progress = { ...progress, ...partial };
      await repo.setActionResult(db, workspaceId, actionId, progress);
    },
  };
  try {
    const input = op.validate(a.input);
    const result = await op.run(ctx, input);
    // Aborted (cancel, lease lost, shutdown): never verify or record a partial result as success.
    if (hooks.signal?.aborted) throw hooks.signal.reason instanceof Error ? hooks.signal.reason : new Error("Aborted");
    await transition(db, workspaceId, actionId, "running", "verifying", "Execution finished; verifying", { result });
    const v = await op.verify(ctx, input, result);
    if (v.ok) {
      await transition(db, workspaceId, actionId, "verifying", "succeeded", `Verified: ${v.detail}`, { result: { ...result, verification: v } });
      await repo.notify(db, workspaceId, { kind: "action", severity: "info", title: `${a.title} succeeded`, body: v.detail, link: `/app/automation/history` });
      return result;
    }
    await transition(db, workspaceId, actionId, "verifying", "failed", `Verification failed: ${v.detail}`, { result: { ...result, verification: v } });
    return { failedVerification: v.detail };
  } catch (e) {
    const msg = (e as Error).message;
    // On abort the worker settles the action (cancel) or the next lease holder recovers it.
    if (hooks.signal?.aborted) throw e;
    const final = job.attempts >= job.maxAttempts;
    const cur = await repo.getAction(db, workspaceId, actionId);
    if (cur?.status === "running") {
      await transition(db, workspaceId, actionId, "running", final ? "failed" : "queued", final ? `Failed: ${msg}` : `Attempt failed, will retry: ${msg}`);
    }
    if (final) await repo.notify(db, workspaceId, { kind: "action", severity: "high", title: `${a.title} failed`, body: msg, link: `/app/automation/history`, dedupeKey: `action-failed:${actionId}` });
    throw e;
  }
}

/**
 * Observation Agent tick: proposes recrawls for websites whose interval elapsed.
 * Runs on the worker; idempotent (skips sites with an action already in flight).
 */
export async function tick(db: Db) {
  const proposals: string[] = [];
  for (const ws of await repo.listWorkspaces(db)) {
    const inFlight = new Set((await repo.listActions(db, ws.id, { status: ["awaiting_approval", "approved", "queued", "running", "verifying"] })).flatMap((a) => a.targets));
    for (const site of await repo.listWebsites(db, ws.id)) {
      if (!site.recrawlIntervalHours || inFlight.has(`website:${site.id}`)) continue;
      const [last] = await repo.listCrawls(db, ws.id, site.id, 1);
      const due = !last || Date.now() - last.createdAt.getTime() > site.recrawlIntervalHours * 3600_000;
      if (!due) continue;
      const a = await propose(db, { workspaceId: ws.id, projectId: site.projectId, operation: "crawl.website", input: { websiteId: site.id }, trigger: "schedule", principal: { kind: "agent", id: "observation-agent", agentType: "observation" } });
      proposals.push(a.id);
    }
    proposals.push(...await scheduleSearchConsoleSyncs(db, ws.id, inFlight, async (input) =>
      (await propose(db, { workspaceId: ws.id, operation: "gsc.sync", input, trigger: "schedule", principal: { kind: "agent", id: "observation-agent", agentType: "observation" } })).id));
    proposals.push(...await scheduleGithubCollections(db, ws.id, inFlight, async (input) =>
      (await propose(db, { workspaceId: ws.id, operation: "github.collect", input, trigger: "schedule", principal: { kind: "agent", id: "observation-agent", agentType: "observation" } })).id));
  }
  // ConversionPilot retention: delete events and exposures older than each site keeps them.
  await repo.purgeExpiredConversionData(db);
  return proposals;
}
