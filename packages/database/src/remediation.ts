/**
 * Remediation storage. Status changes are conditional UPDATEs (status in the expected set, in this
 * workspace) with the audit row in the same transaction. Permission checks live in the caller
 * (packages/autopilot/src/remediation.ts); the approval gate for the apply job lives here, under a row lock.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Role } from "@sitesense/policies";
import type { Db } from "./client";
import * as t from "./schema";

export const REMEDIATION_APPLY_JOB = "remediation.apply";
export const REMEDIATION_ROLLBACK_JOB = "remediation.rollback";
export type Remediation = typeof t.remediations.$inferSelect;
export type RemediationStatus = Remediation["status"];
export type SiteConnection = typeof t.siteConnections.$inferSelect;
export const OPEN_REMEDIATION: RemediationStatus[] = ["awaiting_approval", "approved", "applying", "verifying", "rolling_back"];

export type RemediationActor = { kind: "user" | "api_key" | "agent" | "system"; id: string };
const auditRow = (workspaceId: string, actor: RemediationActor, action: string, id: string, data?: Record<string, unknown>) =>
  ({ workspaceId, actorKind: actor.kind, actorId: actor.id, action, target: `remediation:${id}`, data: data ?? null });

// ---- Site connections ----------------------------------------------------------

export async function upsertSiteConnection(db: Db, workspaceId: string, c: { websiteId: string; kind: string; config: Record<string, unknown>; liveVerify: boolean; createdBy: string }) {
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(t.siteConnections).values({ workspaceId, ...c, status: "active" })
      .onConflictDoUpdate({ target: t.siteConnections.websiteId, set: { kind: c.kind, config: c.config, liveVerify: c.liveVerify, status: "active", createdBy: c.createdBy }, setWhere: eq(t.siteConnections.workspaceId, workspaceId) })
      .returning();
    if (!row) throw new Error("That website belongs to another workspace");
    await tx.insert(t.auditEvents).values({ workspaceId, actorKind: "user", actorId: c.createdBy, action: "site-connection.save", target: `website:${c.websiteId}`, data: { kind: c.kind, liveVerify: c.liveVerify, config: c.config } });
    return row;
  });
}

export async function getSiteConnection(db: Db, workspaceId: string, websiteId: string) {
  const [r] = await db.select().from(t.siteConnections).where(and(eq(t.siteConnections.workspaceId, workspaceId), eq(t.siteConnections.websiteId, websiteId)));
  return r ?? null;
}
export async function getSiteConnectionById(db: Db, workspaceId: string, id: string) {
  const [r] = await db.select().from(t.siteConnections).where(and(eq(t.siteConnections.workspaceId, workspaceId), eq(t.siteConnections.id, id)));
  return r ?? null;
}
export async function listSiteConnections(db: Db, workspaceId: string) {
  return db.select().from(t.siteConnections).where(eq(t.siteConnections.workspaceId, workspaceId)).orderBy(desc(t.siteConnections.createdAt));
}
export async function deleteSiteConnection(db: Db, workspaceId: string, websiteId: string, actorId: string) {
  return db.transaction(async (tx) => {
    const r = await tx.delete(t.siteConnections).where(and(eq(t.siteConnections.workspaceId, workspaceId), eq(t.siteConnections.websiteId, websiteId))).returning({ id: t.siteConnections.id });
    if (r.length) await tx.insert(t.auditEvents).values({ workspaceId, actorKind: "user", actorId, action: "site-connection.remove", target: `website:${websiteId}` });
    return r.length > 0;
  });
}

// ---- Site-level verification inputs (Phase E3) -------------------------------------

/** The newest completed crawl of a website, if any: the link graph site-level verification starts from. */
export async function latestSucceededCrawl(db: Db, workspaceId: string, websiteId: string) {
  const [c] = await db.select().from(t.crawls).where(and(eq(t.crawls.workspaceId, workspaceId), eq(t.crawls.websiteId, websiteId), eq(t.crawls.status, "succeeded"))).orderBy(desc(t.crawls.createdAt)).limit(1);
  return c ?? null;
}

/**
 * From a stored crawl: the pages that link to each of `targets` (internal links, at most `perTarget`
 * each), and the pages whose title or meta description is one of `titles` / `descriptions`.
 */
export async function crawlNeighbours(db: Db, workspaceId: string, crawlId: string, q: { targets: string[]; titles: string[]; descriptions: string[]; perTarget?: number; limit?: number }) {
  const linkers = new Map<string, string[]>();
  if (q.targets.length) {
    const rows = await db.select({ from: t.crawlLinks.fromUrl, to: t.crawlLinks.toUrl }).from(t.crawlLinks)
      .where(and(eq(t.crawlLinks.workspaceId, workspaceId), eq(t.crawlLinks.crawlId, crawlId), eq(t.crawlLinks.internal, true), inArray(t.crawlLinks.toUrl, q.targets.slice(0, 200)))).limit(q.limit ?? 2000);
    for (const r of rows) {
      const l = linkers.get(r.to) ?? linkers.set(r.to, []).get(r.to)!;
      if (r.from !== r.to && !l.includes(r.from) && l.length < (q.perTarget ?? 25)) l.push(r.from);
    }
  }
  const pagesWith = async (col: typeof t.crawlPages.title | typeof t.crawlPages.metaDescription, values: string[]) => values.length
    ? (await db.select({ url: t.crawlPages.url }).from(t.crawlPages).where(and(eq(t.crawlPages.workspaceId, workspaceId), eq(t.crawlPages.crawlId, crawlId), inArray(col, [...new Set(values)].slice(0, 50)))).limit(q.limit ?? 200)).map((r) => r.url)
    : [];
  return { linkers, sameTitle: await pagesWith(t.crawlPages.title, q.titles), sameDescription: await pagesWith(t.crawlPages.metaDescription, q.descriptions) };
}

// ---- Remediations --------------------------------------------------------------

export async function insertRemediation(db: Db, workspaceId: string, row: Omit<typeof t.remediations.$inferInsert, "workspaceId">, actor: RemediationActor) {
  return db.transaction(async (tx) => {
    const [r] = await tx.insert(t.remediations).values({ ...row, workspaceId }).returning();
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, actor, "remediation.propose", r!.id, { websiteId: r!.websiteId, adapter: r!.adapter, fingerprint: r!.fingerprint, edits: r!.edits.length, refused: r!.refused.length, status: r!.status }));
    return r!;
  });
}

export async function getRemediation(db: Db, workspaceId: string, id: string) {
  const [r] = await db.select().from(t.remediations).where(and(eq(t.remediations.workspaceId, workspaceId), eq(t.remediations.id, id)));
  return r ?? null;
}

export async function listRemediations(db: Db, workspaceId: string, opts: { statuses?: RemediationStatus[]; websiteId?: string; limit?: number } = {}) {
  return db.select().from(t.remediations)
    .where(and(eq(t.remediations.workspaceId, workspaceId), opts.statuses?.length ? inArray(t.remediations.status, opts.statuses) : undefined, opts.websiteId ? eq(t.remediations.websiteId, opts.websiteId) : undefined))
    .orderBy(desc(t.remediations.updatedAt)).limit(opts.limit ?? 100);
}

export async function findOpenRemediation(db: Db, workspaceId: string, websiteId: string, fingerprint: string) {
  const [r] = await db.select().from(t.remediations).where(and(eq(t.remediations.workspaceId, workspaceId), eq(t.remediations.websiteId, websiteId), eq(t.remediations.fingerprint, fingerprint), inArray(t.remediations.status, OPEN_REMEDIATION)));
  return r ?? null;
}

export async function listRemediationApprovals(db: Db, workspaceId: string, id: string) {
  return db.select().from(t.remediationApprovals).where(and(eq(t.remediationApprovals.workspaceId, workspaceId), eq(t.remediationApprovals.remediationId, id))).orderBy(desc(t.remediationApprovals.createdAt));
}

export async function remediationAuditTrail(db: Db, workspaceId: string, id: string) {
  return db.select().from(t.auditEvents).where(and(eq(t.auditEvents.workspaceId, workspaceId), eq(t.auditEvents.target, `remediation:${id}`))).orderBy(t.auditEvents.createdAt);
}

/** Conditional status change with an audit row. Returns null when the remediation was not in `from`. */
export async function transitionRemediation(db: Db, workspaceId: string, id: string, from: RemediationStatus[], set: Partial<typeof t.remediations.$inferInsert>, actor: RemediationActor, action: string, data?: Record<string, unknown>) {
  return db.transaction(async (tx) => {
    const [r] = await tx.update(t.remediations).set({ ...set, updatedAt: new Date() })
      .where(and(eq(t.remediations.workspaceId, workspaceId), eq(t.remediations.id, id), inArray(t.remediations.status, from))).returning();
    if (!r) return null;
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, actor, action, id, data));
    return r;
  });
}

export async function updateRemediation(db: Db, workspaceId: string, id: string, set: Partial<typeof t.remediations.$inferInsert>) {
  const [r] = await db.update(t.remediations).set({ ...set, updatedAt: new Date() }).where(and(eq(t.remediations.workspaceId, workspaceId), eq(t.remediations.id, id))).returning();
  return r ?? null;
}

/**
 * Records an approval of exactly `expectedFingerprint` and moves the remediation to approved, in one
 * transaction. A person approval carries the approver and role; a policy approval carries the rule.
 */
export async function approveRemediationRecord(db: Db, workspaceId: string, id: string, by: { kind: "person"; id: string; name: string; role: Role } | { kind: "policy"; ruleId: string }, expectedFingerprint: string) {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [r] = await tx.update(t.remediations).set({ status: "approved", reviewedBy: by.kind === "person" ? by.id : null, updatedAt: now })
      .where(and(eq(t.remediations.workspaceId, workspaceId), eq(t.remediations.id, id), eq(t.remediations.status, "awaiting_approval"), eq(t.remediations.fingerprint, expectedFingerprint))).returning();
    if (!r) return null;
    const [a] = await tx.insert(t.remediationApprovals).values(by.kind === "person"
      ? { workspaceId, remediationId: id, kind: "person", approvedBy: by.id, approverName: by.name, role: by.role, fingerprint: expectedFingerprint }
      : { workspaceId, remediationId: id, kind: "policy", approverName: `policy rule ${by.ruleId}`, policyRuleId: by.ruleId, fingerprint: expectedFingerprint }).returning();
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, by.kind === "person" ? { kind: "user", id: by.id } : { kind: "system", id: "policy" }, "remediation.approve", id,
      { approvalId: a!.id, kind: by.kind, ...(by.kind === "person" ? { role: by.role } : { policyRuleId: by.ruleId }), fingerprint: expectedFingerprint }));
    return { remediation: r, approval: a! };
  });
}

export type ApplyGate =
  | { ok: true; remediation: Remediation; approval: typeof t.remediationApprovals.$inferSelect; resume: boolean }
  | { ok: false; reason: string; remediation?: Remediation };

/**
 * The apply job's gate, under a row lock. Requires: the stored plan still hashes to its fingerprint
 * (`recompute`), and an approval of that fingerprint by a person who is still a member with one of
 * `approverRoles`, or by a policy rule that still exists and allows remediation. Moves approved →
 * applying (a first attempt) or lets an interrupted attempt (applying/verifying) resume.
 */
export async function claimRemediationForApply(db: Db, workspaceId: string, id: string, approverRoles: readonly Role[], recompute: (r: Remediation) => string): Promise<ApplyGate> {
  return db.transaction(async (tx) => {
    const [r] = await tx.select().from(t.remediations).where(and(eq(t.remediations.workspaceId, workspaceId), eq(t.remediations.id, id))).for("update");
    if (!r) return { ok: false, reason: "deleted" };
    if (!["approved", "applying", "verifying"].includes(r.status)) return { ok: false, reason: `already ${r.status}`, remediation: r };
    const refuse = async (reason: string) => {
      await tx.update(t.remediations).set({ status: "failed", error: `${reason}: nothing was written.`, updatedAt: new Date() }).where(eq(t.remediations.id, id));
      await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "system", id: "remediation-job" }, "remediation.refused", id, { reason, fingerprint: r.fingerprint }));
      return { ok: false as const, reason, remediation: r };
    };
    if (recompute(r) !== r.fingerprint) return r.status === "approved" ? refuse("The stored plan does not match its fingerprint") : { ok: false, reason: "plan changed during apply", remediation: r };
    const approvals = await tx.select({ a: t.remediationApprovals, role: t.memberships.role, rule: t.policyRules.id, ruleEffect: t.policyRules.effect, ruleAction: t.policyRules.actionType, ruleRisk: t.policyRules.maxRisk })
      .from(t.remediationApprovals)
      .leftJoin(t.memberships, and(eq(t.memberships.workspaceId, t.remediationApprovals.workspaceId), eq(t.memberships.userId, t.remediationApprovals.approvedBy)))
      .leftJoin(t.policyRules, and(eq(t.policyRules.workspaceId, t.remediationApprovals.workspaceId), eq(t.policyRules.id, t.remediationApprovals.policyRuleId)))
      .where(and(eq(t.remediationApprovals.workspaceId, workspaceId), eq(t.remediationApprovals.remediationId, id), eq(t.remediationApprovals.fingerprint, r.fingerprint)))
      .orderBy(desc(t.remediationApprovals.createdAt));
    const valid = approvals.find((x) => x.a.kind === "person" ? !!x.role && approverRoles.includes(x.role) : !!x.rule && x.ruleEffect === "allow" && (x.ruleAction === null || x.ruleAction.startsWith("remediation") || x.ruleAction === "*") && ["medium", "high", "critical"].includes(x.ruleRisk ?? "low"));
    if (!valid) return r.status === "approved" ? refuse("No valid approval for this plan") : { ok: false, reason: "approval withdrawn during apply", remediation: r };
    if (r.status !== "approved") return { ok: true, remediation: r, approval: valid.a, resume: true };
    const [q] = await tx.update(t.remediations).set({ status: "applying", attempts: sql`${t.remediations.attempts} + 1`, error: null, updatedAt: new Date() }).where(eq(t.remediations.id, id)).returning();
    await tx.insert(t.auditEvents).values(auditRow(workspaceId, { kind: "system", id: "remediation-job" }, "remediation.apply-start", id, { approvalId: valid.a.id, fingerprint: r.fingerprint }));
    return { ok: true, remediation: q!, approval: valid.a, resume: false };
  });
}
