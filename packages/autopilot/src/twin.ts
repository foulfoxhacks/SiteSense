/**
 * Previews of a remediation on a Digital Twin: the project is copied into the data directory, served on
 * 127.0.0.1, crawled and audited; the plan is applied to the copy; the copy is crawled and audited again.
 * The before/after audit diff is stored on the remediation. Nothing is written to the real project.
 *
 * Static HTML only: a Next.js twin would have to be built, which runs the project's own code with
 * SiteSense's privileges, so Next.js previews show the source-level result (the adapter's reading of
 * each page on the copy) without serving it. WordPress needs a staging site.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { crawl } from "@sitesense/crawling";
import { runAuditAsync, type Finding } from "@sitesense/site-audit";
import {
  applyEdits, auditDiff, closePreview, conflicts, copyToTwin, getAdapterFactory, listPreviews, opPath, openPreview, confinedFetch, previewLimits, removeTwin, revealedPaths, twinsDir, type PatchOp,
} from "@sitesense/adapters";
import { roleHas } from "@sitesense/policies";
import type { Person } from "./publish";
import { RemediationError } from "./remediation";

export const REMEDIATION_PREVIEW_JOB = "remediation.preview";
const PREVIEWABLE = ["awaiting_approval", "approved"];
const brief = (f: Finding) => ({ checkId: f.checkId, severity: f.severity, title: f.title, urls: f.affectedUrls.slice(0, 5) });

/** Queues a preview. People with write access may ask; it never touches the real site. */
export async function requestPreview(db: Db, workspaceId: string, who: Person, id: string) {
  if (!roleHas(who.role, "project.write")) throw new RemediationError("You cannot preview changes in this workspace.", "forbidden");
  const r = await repo.getRemediation(db, workspaceId, id);
  if (!r) throw new RemediationError("Change not found.", "not-found");
  if (!PREVIEWABLE.includes(r.status)) throw new RemediationError("Only changes that are not yet applied can be previewed.", "conflict");
  if (r.adapter === "wordpress") throw new RemediationError("WordPress previews need a staging site: connect the staging site as its own website and propose the change there first.", "invalid");
  await repo.updateRemediation(db, workspaceId, id, { preview: { status: "queued", at: new Date().toISOString(), requestedBy: who.id } });
  await repo.audit(db, { workspaceId, actorKind: "user", actorId: who.id, action: "remediation.preview-request", target: `remediation:${id}` });
  return repo.enqueueJob(db, workspaceId, REMEDIATION_PREVIEW_JOB, { remediationId: id }, { maxAttempts: 1, concurrencyKey: "remediation-preview", concurrencyLimit: previewLimits().max });
}

export interface PreviewContext { env?: NodeJS.ProcessEnv; maxPages?: number; signal?: AbortSignal }

/** Job `remediation.preview`. */
export async function previewRemediationJob(db: Db, job: { workspaceId: string; payload: unknown }, ctx: PreviewContext = {}) {
  const { remediationId: id } = job.payload as { remediationId: string };
  const ws = job.workspaceId;
  const env = ctx.env ?? process.env;
  const set = (preview: Record<string, unknown>) => repo.updateRemediation(db, ws, id, { preview: { ...preview, at: new Date().toISOString() } });
  const r = await repo.getRemediation(db, ws, id);
  if (!r || !PREVIEWABLE.includes(r.status)) return { previewed: false };
  const conn = r.connectionId ? await repo.getSiteConnectionById(db, ws, r.connectionId) : null;
  const site = await repo.getWebsite(db, ws, r.websiteId);
  const factory = conn ? getAdapterFactory(conn.kind) : undefined;
  if (!conn || !site || !factory || factory.location !== "folder" || typeof conn.config.root !== "string") {
    await set({ status: "unsupported", reason: "Previews need a project folder (static HTML or Next.js). WordPress needs a staging site." });
    return { previewed: false };
  }
  const base = twinsDir(env);
  const limits = previewLimits(env);
  // Earlier previews of this change are replaced.
  for (const p of listPreviews()) if (p.id.startsWith(`${id.slice(0, 8)}-`)) await closePreview(p.id);
  let twin: Awaited<ReturnType<typeof copyToTwin>>;
  try { twin = await copyToTwin(conn.config.root, base, id.slice(0, 8)); } catch (e) { await set({ status: "failed", reason: (e as Error).message }); return { previewed: false }; }
  let served = false;
  try {
    const adapter = await factory.open({ ...conn.config, root: twin.dir }, { siteUrl: site.url });
    const stale = await conflicts(adapter, r.edits, "before");
    if (stale.length) { await set({ status: "failed", reason: `The project changed since this plan was made (${stale.map((s) => s.label).join(", ")}). Propose the change again.` }); return { previewed: false }; }
    const ops = r.ops as PatchOp[];
    const paths = [...new Set(ops.map(opPath).filter((p): p is string => !!p))];
    const pageStates = async () => Object.fromEntries(await Promise.all(paths.map(async (p) => {
      const s = await adapter.readPage(p);
      return [p, s ? { title: s.title, description: s.description, canonical: s.canonical, robots: s.robots, jsonLdTypes: s.jsonLdTypes } : null] as const;
    })));
    if (conn.kind !== "static") {
      const before = await pageStates();
      await applyEdits(adapter, r.edits);
      const after = await pageStates();
      await set({ status: "ready", kind: "source", note: `${factory.label} previews show how SiteSense reads each changed page on a copy of the project. The copy is not built or served: building runs the project's own code.`, pages: paths.map((p) => ({ path: p, before: before[p], after: after[p] })) });
      return { previewed: true };
    }
    const preview = await openPreview(base, twin.dir, limits);
    served = true;
    const audit = async () => {
      const result = await crawl({ startUrl: `${preview.url}/`, maxPages: ctx.maxPages ?? Number(env.SITESENSE_PREVIEW_MAX_PAGES ?? 200), maxDepth: 10, concurrency: 4, perHostDelayMs: 0, allowPrivateNetwork: true, checkExternalLinks: false, retries: 0, timeoutMs: 10_000, fetchImpl: confinedFetch(preview.url), signal: ctx.signal });
      return { result, findings: await runAuditAsync(result) };
    };
    const before = await audit();
    await applyEdits(adapter, r.edits);
    const after = await audit();
    const diff = auditDiff(before.findings, after.findings, preview.url, preview.url, revealedPaths(before.result.pages, after.result.pages));
    await set({
      status: "ready", kind: "served", url: preview.url, expiresAt: preview.expiresAt.toISOString(), fingerprint: r.fingerprint,
      pagesBefore: before.result.pages.length, pagesAfter: after.result.pages.length, findingsBefore: before.findings.length, findingsAfter: after.findings.length,
      resolved: diff.resolved.map(brief), introduced: diff.introduced.map(brief), revealed: diff.revealed.map(brief),
      note: "The copy is crawled on 127.0.0.1 only; links to other hosts, including the live site, are not followed.",
    });
    return { previewed: true };
  } catch (e) {
    await set({ status: "failed", reason: (e as Error).message });
    return { previewed: false };
  } finally {
    if (!served) await removeTwin(base, twin.dir).catch(() => undefined);
  }
}
