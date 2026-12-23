/**
 * Remediation: a typed change to a website, planned as exact edits, approved, applied, verified and
 * rolled back automatically when verification fails.
 *
 * plan (stored, with a fingerprint of the exact edits) → approval (a person with remediation.approve,
 * or an explicit policy rule; never an API key or agent) → apply job on the Execution Fabric (gate:
 * the stored plan still matches its fingerprint and an approval of that fingerprint is still valid) →
 * remediations budget → snapshot → all-or-nothing write → read back → verification (the adapter's view
 * of each page, and for live sites a re-fetch and re-audit of the affected URLs) → applied, or an
 * automatic rollback to the snapshot. Every step is audit-logged.
 *
 * Default policy: no rule allows remediation, so every change waits for a person; the remediations
 * budget is 0 by default, so nothing is applied until an admin sets a limit.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import {
  AdapterError, ApplyError, allowedRoots, applyEdits, auditDiff, checkAllowedRoot, conflicts, describeOp, fetchedPageState, fetchPage, fetchText, getAdapterFactory, inverse,
  opPath, opSatisfied, OpError, pageAuditAsync, planFingerprint, readBack, regressions, revealedPaths, sitemapXml, validateOps, type Detection, type Edit, type PatchOp, type SiteAdapter,
} from "@sitesense/adapters";
import { WORDPRESS_PROVIDER, wordpressAdapterFor } from "@sitesense/integrations";
import { evaluate, roleHas, ROLES, type Principal } from "@sitesense/policies";
import type { Person } from "./publish";

export const REMEDIATION_RISK = "medium" as const;
const APPROVER_ROLES = ROLES.filter((r) => roleHas(r, "remediation.approve"));

export class RemediationError extends Error {
  constructor(message: string, readonly code: "forbidden" | "invalid" | "not-found" | "conflict") { super(message); }
}

export interface RemediationContext {
  secretKey: string;
  env?: NodeJS.ProcessEnv;
  /** Live verification: how many times to re-fetch before deciding (caches and CDNs), and the wait between. */
  verifyAttempts?: number;
  verifyDelayMs?: number;
}

const fingerprintOf = (r: { adapter: string; connectionId: string | null; ops: unknown[]; edits: Edit[] }) =>
  planFingerprint({ adapter: r.adapter, site: r.connectionId ?? "", ops: r.ops as PatchOp[], edits: r.edits });

// ---- Site connections -------------------------------------------------------------

export interface SiteConnectionInput { websiteId: string; kind: string; root?: string; integrationId?: string; liveVerify?: boolean }

/** Owners and admins choose how SiteSense may change a website. The adapter must detect the site. */
export async function saveSiteConnection(db: Db, workspaceId: string, who: Person, input: SiteConnectionInput, ctx: RemediationContext): Promise<{ connection: repo.SiteConnection; detection: Detection }> {
  if (!roleHas(who.role, "integration.manage")) throw new RemediationError("Only owners and admins can connect a website for changes.", "forbidden");
  const site = await repo.getWebsite(db, workspaceId, input.websiteId);
  if (!site) throw new RemediationError("Website not found.", "not-found");
  const factory = getAdapterFactory(input.kind);
  if (!factory) throw new RemediationError("Choose how the site is built.", "invalid");
  let config: Record<string, unknown>;
  if (factory.location === "folder") {
    try { config = { root: await checkAllowedRoot(String(input.root ?? "").trim(), allowedRoots(ctx.env)) }; } catch (e) { throw new RemediationError((e as Error).message, "invalid"); }
  } else if (input.kind === WORDPRESS_PROVIDER) {
    const conn = (await repo.listIntegrations(db, workspaceId, WORDPRESS_PROVIDER)).find((r) => r.id === input.integrationId && r.status === "connected");
    if (!conn) throw new RemediationError("Choose a connected WordPress site.", "invalid");
    config = { integrationId: conn.id };
  } else config = { integrationId: input.integrationId ?? null };
  const tmp = { id: "", workspaceId, websiteId: site.id, kind: input.kind, config, liveVerify: !!input.liveVerify, status: "active" as const, createdBy: who.id, createdAt: new Date() };
  let detection: Detection;
  try { detection = await (await openAdapter(db, workspaceId, tmp, site.url, ctx)).detect(); } catch (e) { throw new RemediationError((e as Error).message, "invalid"); }
  if (!detection.ok) throw new RemediationError(`This does not look like a ${factory.label}: ${detection.facts.join("; ")}.`, "invalid");
  const connection = await repo.upsertSiteConnection(db, workspaceId, { websiteId: site.id, kind: input.kind, config, liveVerify: !!input.liveVerify, createdBy: who.id });
  return { connection, detection };
}

/** Opens the adapter of a site connection. Folders are checked against the allowed roots every time. */
export async function openAdapter(db: Db, workspaceId: string, conn: repo.SiteConnection, siteUrl: string, ctx: RemediationContext): Promise<SiteAdapter> {
  const factory = getAdapterFactory(conn.kind);
  if (!factory) throw new AdapterError(`No adapter for ${conn.kind} is installed.`, "not-found");
  if (conn.kind === WORDPRESS_PROVIDER) {
    const a = await wordpressAdapterFor({ db, workspaceId, secretKey: ctx.secretKey }, String(conn.config.integrationId ?? ""));
    if (!a) throw new AdapterError("The WordPress connection is missing, turned off or failing.", "auth");
    return a;
  }
  if (factory.location === "folder") await checkAllowedRoot(String(conn.config.root ?? ""), allowedRoots(ctx.env));
  return factory.open(conn.config, { siteUrl });
}

// ---- Proposals and decisions --------------------------------------------------------

export interface ProposeRemediationInput { websiteId: string; ops: unknown; findings?: string[]; title?: string }

function proposer(p: Principal) {
  if (p.kind === "user") { if (!roleHas(p.role, "project.write")) throw new RemediationError("You cannot propose changes in this workspace.", "forbidden"); return { kind: "user" as const, id: p.id }; }
  if (p.kind === "api_key") { if (!p.scopes.includes("project.write")) throw new RemediationError("API key lacks scope project.write.", "forbidden"); return { kind: "api_key" as const, id: p.id }; }
  return { kind: "agent" as const, id: p.agentType };
}

/**
 * Plans and stores a remediation. People with project.write, API keys with that scope and agents may
 * propose; nobody's proposal approves itself. The policy decides: deny, wait for a person (default), or
 * an explicit allow rule that approves this exact plan.
 */
export async function proposeRemediation(db: Db, workspaceId: string, principal: Principal, input: ProposeRemediationInput, ctx: RemediationContext) {
  const actor = proposer(principal);
  let ops: PatchOp[];
  try { ops = validateOps(input.ops); } catch (e) { throw new RemediationError((e as OpError).message, "invalid"); }
  const site = await repo.getWebsite(db, workspaceId, input.websiteId);
  if (!site) throw new RemediationError("Website not found.", "not-found");
  const conn = await repo.getSiteConnection(db, workspaceId, site.id);
  if (!conn || conn.status !== "active") throw new RemediationError("This website is not connected for changes. An owner or admin can connect it on the Remediation page.", "invalid");
  let adapter: SiteAdapter;
  try { adapter = await openAdapter(db, workspaceId, conn, site.url, ctx); } catch (e) { throw new RemediationError((e as Error).message, "invalid"); }
  const plan = await adapter.plan(ops).catch((e: Error) => { throw new RemediationError(`Could not plan the change: ${e.message}`, "invalid"); });
  if (!plan.edits.length) throw new RemediationError(`Nothing can be changed: ${plan.refused.map((r) => r.reason).join(" ") || "no edits"}`, "invalid");
  const fingerprint = planFingerprint({ adapter: conn.kind, site: conn.id, ops, edits: plan.edits });
  const existing = await repo.findOpenRemediation(db, workspaceId, site.id, fingerprint);
  if (existing) return { remediation: existing, existing: true };
  const ws = await repo.getWorkspace(db, workspaceId);
  const decision = evaluate(
    { workspaceId, projectId: site.projectId, actionType: "remediation.apply", resource: `website:${site.id}`, risk: REMEDIATION_RISK, mutates: true, principal },
    { autonomy: ws!.autonomy, rules: await repo.policyRulesFor(db, workspaceId), budgets: await repo.budgetsFor(db, workspaceId) },
  );
  const title = (input.title?.trim() || (ops.length === 1 ? describeOp(ops[0]!) : `${ops.length} changes on ${new URL(site.url).host}`)).slice(0, 200);
  const r = await repo.insertRemediation(db, workspaceId, {
    websiteId: site.id, connectionId: conn.id, adapter: conn.kind, title, status: decision.effect === "deny" ? "denied" : "awaiting_approval",
    ops, edits: plan.edits, refused: plan.refused, notes: plan.notes, fingerprint, findings: (input.findings ?? []).slice(0, 100).map(String),
    proposedByKind: actor.kind, proposedBy: actor.id, decision: { ...decision, at: new Date().toISOString() }, error: decision.effect === "deny" ? decision.reasons.join("; ") : null,
  }, actor);
  if (decision.effect === "allow" && decision.matchedRuleId) {
    const a = await repo.approveRemediationRecord(db, workspaceId, r.id, { kind: "policy", ruleId: decision.matchedRuleId }, fingerprint);
    if (a) { await enqueueApply(db, workspaceId, a.remediation, a.approval.id); return { remediation: (await repo.getRemediation(db, workspaceId, r.id))!, existing: false }; }
  }
  if (r.status === "awaiting_approval") await repo.notify(db, workspaceId, { kind: "approval", severity: "medium", title: `Approval needed: ${title}`, body: `${plan.edits.length} change(s) to ${new URL(site.url).host}`, link: `/app/remediation/${r.id}`, dedupeKey: `remediation:${r.id}` });
  return { remediation: r, existing: false };
}

async function enqueueApply(db: Db, workspaceId: string, r: repo.Remediation, approvalId: string) {
  const job = await repo.enqueueJob(db, workspaceId, repo.REMEDIATION_APPLY_JOB, { remediationId: r.id, approvalId }, {
    maxAttempts: 3, idempotencyKey: `remediation-apply:${approvalId}`, concurrencyKey: `remediation-site:${r.websiteId}`, concurrencyLimit: 1,
  });
  await repo.updateRemediation(db, workspaceId, r.id, { jobId: job.id });
  return job;
}

function need(who: Person, perm: "remediation.approve") {
  if (!roleHas(who.role, perm)) throw new RemediationError("Only owners and admins can approve, reject or roll back changes to a website.", "forbidden");
}

/** Approves exactly the plan the reviewer saw (`expectedFingerprint`) and queues the apply job. */
export async function approveRemediation(db: Db, workspaceId: string, who: Person, id: string, expectedFingerprint: string) {
  need(who, "remediation.approve");
  const a = await repo.approveRemediationRecord(db, workspaceId, id, { kind: "person", id: who.id, name: who.name, role: who.role }, expectedFingerprint);
  if (!a) throw new RemediationError("The change was changed or is no longer waiting for approval; reload it and review again.", "conflict");
  const job = await enqueueApply(db, workspaceId, a.remediation, a.approval.id);
  return { ...a, jobId: job.id };
}

export async function rejectRemediation(db: Db, workspaceId: string, who: Person, id: string, note: string) {
  need(who, "remediation.approve");
  const r = await repo.transitionRemediation(db, workspaceId, id, ["awaiting_approval"], { status: "rejected", reviewedBy: who.id, reviewNote: note.trim().slice(0, 1000) || "Rejected" }, { kind: "user", id: who.id }, "remediation.reject", { note: note.slice(0, 1000) });
  if (!r) throw new RemediationError("Only changes waiting for approval can be rejected.", "conflict");
  return r;
}

/** Approvers, or the person who proposed it, can cancel. A running change is stopped and rolled back. */
export async function cancelRemediation(db: Db, workspaceId: string, who: Person, id: string) {
  const cur = await repo.getRemediation(db, workspaceId, id);
  if (!cur) throw new RemediationError("Change not found.", "not-found");
  if (!roleHas(who.role, "remediation.approve") && !(cur.proposedByKind === "user" && cur.proposedBy === who.id && roleHas(who.role, "project.write"))) throw new RemediationError("Only the person who proposed it or an owner or admin can cancel this change.", "forbidden");
  if (cur.status === "applying" || cur.status === "verifying") {
    const r = cur.jobId ? await repo.cancelJob(db, workspaceId, cur.jobId) : "not-cancellable";
    if (r !== "requested" && r !== "cancelled") throw new RemediationError("The change is being applied and cannot be stopped now.", "conflict");
    await repo.audit(db, { workspaceId, actorKind: "user", actorId: who.id, action: "remediation.cancel-requested", target: `remediation:${id}` });
    return "requested" as const;
  }
  const r = await repo.transitionRemediation(db, workspaceId, id, ["awaiting_approval", "approved"], { status: "cancelled" }, { kind: "user", id: who.id }, "remediation.cancel");
  if (!r) throw new RemediationError(`A change that is ${cur.status.replace("_", " ")} cannot be cancelled.`, "conflict");
  if (r.jobId) await repo.cancelJob(db, workspaceId, r.jobId);
  return "cancelled" as const;
}

/** Rolls back an applied change, if the site still holds exactly what SiteSense wrote. */
export async function requestRollback(db: Db, workspaceId: string, who: Person, id: string) {
  need(who, "remediation.approve");
  const r = await repo.transitionRemediation(db, workspaceId, id, ["applied"], { status: "rolling_back" }, { kind: "user", id: who.id }, "remediation.rollback-request");
  if (!r) throw new RemediationError("Only applied changes can be rolled back.", "conflict");
  const job = await repo.enqueueJob(db, workspaceId, repo.REMEDIATION_ROLLBACK_JOB, { remediationId: id, requestedBy: who.id }, { maxAttempts: 3, idempotencyKey: `remediation-rollback:${id}`, concurrencyKey: `remediation-site:${r.websiteId}`, concurrencyLimit: 1 });
  await repo.updateRemediation(db, workspaceId, id, { jobId: job.id });
  return r;
}

// ---- The apply job ------------------------------------------------------------------

export class RemediationCancelled extends Error { constructor() { super("Cancelled"); } }

interface JobLike { workspaceId: string; payload: unknown }

/** Writes every target back to its snapshot content where it differs. Returns targets that still differ. */
async function restore(adapter: SiteAdapter, edits: Edit[]) {
  for (const e of [...edits].reverse()) {
    try { if ((await adapter.read(e.target)) !== e.before) await adapter.write(e.target, e.before); } catch { /* reported below */ }
  }
  return conflicts(adapter, edits, "before").catch(() => edits.map((e) => ({ target: e.target, label: e.label })));
}

/** Expected live text of site files after the change. */
function siteFileChecks(ops: PatchOp[]) {
  return ops.flatMap((op) => op.kind === "set-robots-txt" ? [{ path: "/robots.txt", expect: op.content }] : op.kind === "set-sitemap" ? [{ path: "/sitemap.xml", expect: sitemapXml(op.urls) }] : []);
}

async function liveAudit(siteUrl: string, paths: string[], allowPrivateNetwork: boolean) {
  const origin = new URL(siteUrl).origin;
  const pages = await Promise.all(paths.map((p) => fetchPage(new URL(p, origin).toString(), { allowPrivateNetwork })));
  return { pages, findings: await pageAuditAsync(pages, siteUrl) };
}
const brief = (f: { checkId: string; severity: string; title: string; affectedUrls: string[] }) => ({ checkId: f.checkId, severity: f.severity, title: f.title, urls: f.affectedUrls.slice(0, 5) });

/**
 * Checks the change against the plan: the adapter's own view of each page, and for live sites the
 * fetched pages, site files and a before/after audit of the affected URLs.
 */
async function verify(adapter: SiteAdapter, r: repo.Remediation, conn: repo.SiteConnection, site: { url: string; allowPrivateNetwork: boolean }, before: Awaited<ReturnType<typeof liveAudit>> | null, ctx: RemediationContext) {
  const ops = r.ops as PatchOp[];
  const differences: string[] = [];
  const back = await readBack(adapter, r.edits);
  for (const b of back) differences.push(`${b.label} does not hold the planned content after writing`);
  const origin = new URL(site.url).origin;
  const paths = [...new Set(ops.map(opPath).filter((p): p is string => !!p))];
  for (const path of paths) {
    const state = await adapter.readPage(path);
    for (const op of ops.filter((o) => opPath(o) === path)) {
      const d = state ? opSatisfied(op, state, new URL(path, origin).toString()) : "page not found";
      if (d) differences.push(`${path} (${adapter.label}): ${d}`);
    }
  }
  let live: Record<string, unknown> | null = null;
  let regress: ReturnType<typeof regressions> = [];
  if (conn.liveVerify && !differences.length) {
    const attempts = Math.max(1, ctx.verifyAttempts ?? 3);
    let liveDiffs: string[] = [];
    let after: Awaited<ReturnType<typeof liveAudit>> | null = null;
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((res) => setTimeout(res, ctx.verifyDelayMs ?? 2000));
      liveDiffs = [];
      after = await liveAudit(site.url, paths, site.allowPrivateNetwork);
      after.pages.forEach((p, idx) => {
        const path = paths[idx]!;
        const state = fetchedPageState(p, path);
        for (const op of ops.filter((o) => opPath(o) === path)) {
          const d = state ? opSatisfied(op, state, p.finalUrl) : `HTTP ${p.finalStatus ?? p.error}`;
          if (d) liveDiffs.push(`${path} (live): ${d}`);
        }
      });
      for (const f of siteFileChecks(ops)) {
        const got = await fetchText(new URL(f.path, origin).toString(), { allowPrivateNetwork: site.allowPrivateNetwork });
        if (got.text !== f.expect) liveDiffs.push(`${f.path} (live) does not show the new content (HTTP ${got.status ?? got.error})`);
      }
      if (!liveDiffs.length) break;
    }
    differences.push(...liveDiffs);
    const diff = before && after ? auditDiff(before.findings, after.findings, origin, origin, revealedPaths(before.pages, after.pages)) : null;
    regress = diff ? regressions(diff) : [];
    live = { pages: paths.length, resolved: diff?.resolved.map(brief) ?? [], introduced: diff?.introduced.map(brief) ?? [], revealed: diff?.revealed.map(brief) ?? [] };
  }
  return { ok: differences.length === 0 && regress.length === 0, differences, regressions: regress.map(brief), live, method: conn.liveVerify ? "adapter read-back and live re-fetch with audit" : "adapter read-back (the live site was not fetched)" };
}

/** Job `remediation.apply`. Writes only through claimRemediationForApply's gate. */
export async function applyRemediationJob(db: Db, job: JobLike, ctx: RemediationContext & { signal?: AbortSignal }) {
  const { remediationId: id } = job.payload as { remediationId: string };
  const ws = job.workspaceId;
  const sys = { kind: "system" as const, id: "remediation-job" };
  const gate = await repo.claimRemediationForApply(db, ws, id, APPROVER_ROLES, fingerprintOf);
  const cur = gate.ok ? gate.remediation : gate.remediation;
  if (!gate.ok) {
    if (cur && (cur.status === "applying" || cur.status === "verifying")) {
      // The approval or plan changed while a previous attempt was writing: put the site back.
      const a = await openForRemediation(db, ws, cur, ctx).catch(() => null);
      const left = a ? await restore(a.adapter, cur.edits) : cur.edits;
      await repo.transitionRemediation(db, ws, id, ["applying", "verifying"], { status: "failed", error: `Stopped: ${gate.reason}. ${left.length ? "Restoring the previous content failed; check the site." : "The previous content was restored."}` }, sys, "remediation.failed", { reason: gate.reason, restored: !left.length });
    }
    if (gate.reason.startsWith("No valid approval") || gate.reason.startsWith("The stored plan")) await repo.notify(db, ws, { kind: "action", severity: "high", title: "A website change was refused: no valid approval for this plan", link: `/app/remediation/${id}` });
    return { applied: false, reason: gate.reason };
  }
  const r = gate.remediation;
  const finish = async (status: "failed" | "rolled_back" | "cancelled" | "applied", from: repo.RemediationStatus[], set: Partial<repo.Remediation>, action: string, data: Record<string, unknown>, refund: boolean) => {
    if (refund) await repo.consumeBudget(db, ws, "remediations", -1);
    await repo.transitionRemediation(db, ws, id, from, { status, ...set }, sys, action, data);
    if (status !== "applied") await repo.notify(db, ws, { kind: "action", severity: status === "cancelled" ? "info" : "high", title: status === "rolled_back" ? `A website change was rolled back: ${r.title}` : status === "cancelled" ? `A website change was cancelled: ${r.title}` : `A website change failed: ${r.title}`, body: String(set.error ?? "").slice(0, 300), link: `/app/remediation/${id}` });
    else await repo.notify(db, ws, { kind: "action", severity: "info", title: `A website change was applied and verified: ${r.title}`, link: `/app/remediation/${id}` });
    return { applied: status === "applied", status };
  };
  let opened: Awaited<ReturnType<typeof openForRemediation>>;
  try { opened = await openForRemediation(db, ws, r, ctx); } catch (e) {
    return finish("failed", ["applying", "verifying"], { error: `${(e as Error).message} Nothing was written.` }, "remediation.failed", { reason: "adapter" }, !gate.resume);
  }
  const { adapter, conn, site } = opened;
  const aborted = () => ctx.signal?.aborted === true;

  let state: "before" | "after" | "mixed" = "before";
  if (gate.resume) {
    if (!(await conflicts(adapter, r.edits, "after")).length) state = "after";
    else if ((await conflicts(adapter, r.edits, "before")).length) state = "mixed";
    if (state === "mixed") {
      const left = await restore(adapter, r.edits);
      return finish("failed", ["applying", "verifying"], { error: `A previous attempt stopped part-way. ${left.length ? "Restoring the previous content failed; check the site." : "The previous content was restored."}` }, "remediation.failed", { reason: "interrupted", restored: !left.length }, true);
    }
  } else if (!(await repo.consumeBudget(db, ws, "remediations", 1))) {
    return finish("failed", ["applying"], { error: "The remediations budget is used up or not set (Policies); nothing was written." }, "remediation.failed", { reason: "budget" }, false);
  }

  // Findings on the affected pages before the change (live sites only); an interrupted run resumes without them.
  let beforeAudit: Awaited<ReturnType<typeof liveAudit>> | null = null;
  if (state === "before") {
    const bad = await conflicts(adapter, r.edits, "before");
    if (bad.length) return finish("failed", ["applying", "verifying"], { error: `The site changed since this plan was made (${bad.map((b) => b.label).join(", ")}); nothing was written. Propose the change again.` }, "remediation.failed", { reason: "conflict", targets: bad.map((b) => b.target) }, true);
    const paths = [...new Set((r.ops as PatchOp[]).map(opPath).filter((p): p is string => !!p))];
    const before = conn.liveVerify ? await liveAudit(site.url, paths, site.allowPrivateNetwork) : null;
    await repo.updateRemediation(db, ws, id, { snapshot: r.edits.map((e) => ({ target: e.target, content: e.before })), verification: before ? { before: before.findings.map(brief) } : null });
    try {
      await applyEdits(adapter, r.edits, { beforeEach: () => { if (aborted()) throw new RemediationCancelled(); } });
    } catch (e) {
      const ae = e as ApplyError;
      const cancelled = aborted();
      return finish(cancelled ? "cancelled" : "failed", ["applying"], { error: cancelled ? `Cancelled while writing. ${ae.reverted ? "Nothing remains changed." : "Reverting failed; check the site."}` : ae.message }, cancelled ? "remediation.cancelled" : "remediation.failed", { reason: cancelled ? "cancelled" : ae.code, written: ae.written, reverted: ae.reverted }, true);
    }
    await repo.audit(db, { workspaceId: ws, actorKind: "system", actorId: "remediation-job", action: "remediation.written", target: `remediation:${id}`, data: { targets: r.edits.map((e) => e.target) } });
    await repo.transitionRemediation(db, ws, id, ["applying"], { status: "verifying" }, sys, "remediation.verifying");
    beforeAudit = before;
  } else {
    if (r.status === "applying") await repo.transitionRemediation(db, ws, id, ["applying"], { status: "verifying" }, sys, "remediation.verifying", { resumed: true });
  }

  const rollback = async (status: "rolled_back" | "cancelled", reason: string, verification: Record<string, unknown>) => {
    const left = await restore(adapter, r.edits);
    return finish(left.length ? "failed" : status, ["verifying"], { error: `${reason} ${left.length ? `Rolling back failed for ${left.map((l) => l.label).join(", ")}; check the site.` : "The previous content was restored."}`, verification, rolledBackAt: left.length ? null : new Date() },
      left.length ? "remediation.rollback-failed" : status === "cancelled" ? "remediation.cancelled" : "remediation.rolled-back", { reason, restored: !left.length }, true);
  };
  if (aborted()) return rollback("cancelled", "Cancelled before verification.", {});
  let v: Awaited<ReturnType<typeof verify>>;
  try { v = await verify(adapter, r, conn, site, beforeAudit, ctx); } catch (e) {
    return rollback("rolled_back", `Verification could not run: ${(e as Error).message}.`, { error: (e as Error).message });
  }
  const verification = { ...((r.verification as Record<string, unknown> | null) ?? {}), ...v, at: new Date().toISOString() };
  if (aborted()) return rollback("cancelled", "Cancelled during verification.", verification);
  if (!v.ok) return rollback("rolled_back", v.differences.length ? `The result differs from the plan: ${v.differences.slice(0, 5).join("; ")}.` : `The change introduced new problems: ${v.regressions.map((x) => x.title).slice(0, 5).join("; ")}.`, verification);
  return finish("applied", ["verifying"], { verification, appliedAt: new Date(), error: null }, "remediation.applied", { method: v.method }, false);
}

async function openForRemediation(db: Db, ws: string, r: repo.Remediation, ctx: RemediationContext) {
  const conn = r.connectionId ? await repo.getSiteConnectionById(db, ws, r.connectionId) : null;
  if (!conn || conn.status !== "active") throw new AdapterError("The website is no longer connected for changes.", "not-found");
  const site = await repo.getWebsite(db, ws, r.websiteId);
  if (!site) throw new AdapterError("The website was removed.", "not-found");
  return { conn, site, adapter: await openAdapter(db, ws, conn, site.url, ctx) };
}

/** Job `remediation.rollback`: restores the content from before the change, only if the site still holds what SiteSense wrote. */
export async function rollbackRemediationJob(db: Db, job: JobLike, ctx: RemediationContext) {
  const { remediationId: id, requestedBy } = job.payload as { remediationId: string; requestedBy: string };
  const ws = job.workspaceId;
  const sys = { kind: "system" as const, id: "remediation-job" };
  const r = await repo.getRemediation(db, ws, id);
  if (!r || r.status !== "rolling_back") return { rolledBack: false, reason: r ? `already ${r.status}` : "deleted" };
  const back = (error: string, data: Record<string, unknown>) => repo.transitionRemediation(db, ws, id, ["rolling_back"], { status: "applied", error }, sys, "remediation.rollback-refused", data);
  let adapter: SiteAdapter;
  try { adapter = (await openForRemediation(db, ws, r, ctx)).adapter; } catch (e) { await back(`Rollback could not start: ${(e as Error).message}`, { reason: "adapter" }); return { rolledBack: false }; }
  try {
    await applyEdits(adapter, inverse(r.edits));
  } catch (e) {
    const ae = e as ApplyError;
    await back(ae.code === "conflict" ? "Rollback refused: the site changed since this change was applied; nothing was written. Change it by hand." : `Rollback failed: ${ae.message}`, { reason: ae.code, reverted: ae.reverted });
    await repo.notify(db, ws, { kind: "action", severity: "high", title: `A rollback was refused: ${r.title}`, link: `/app/remediation/${id}` });
    return { rolledBack: false };
  }
  const left = await conflicts(adapter, r.edits, "before");
  await repo.transitionRemediation(db, ws, id, ["rolling_back"], { status: left.length ? "failed" : "rolled_back", rolledBackAt: new Date(), error: left.length ? "Rollback written but the read-back differs; check the site." : null }, sys, left.length ? "remediation.rollback-failed" : "remediation.rolled-back", { requestedBy, manual: true });
  return { rolledBack: !left.length };
}

/** Settles a remediation whose job died (worker lost on its last attempt). */
export async function settleAbandonedRemediation(db: Db, workspaceId: string, id: string) {
  const r = await repo.transitionRemediation(db, workspaceId, id, ["applying", "verifying", "rolling_back"], { status: "failed", error: "The worker stopped during the change and the job ran out of attempts. SiteSense could not confirm the site's state: compare it with the diff and roll back by hand if needed." }, { kind: "system", id: "reaper" }, "remediation.abandoned");
  if (r) await repo.notify(db, workspaceId, { kind: "action", severity: "critical", title: `A website change was interrupted: ${r.title}`, link: `/app/remediation/${id}` });
}
