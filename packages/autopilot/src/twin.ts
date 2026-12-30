/**
 * Previews of a remediation on a Digital Twin: the project is copied into the data directory, served on
 * 127.0.0.1, crawled and audited; the plan is applied to the copy; the copy is crawled and audited again.
 * The before/after audit diff is stored on the remediation. Nothing is written to the real project.
 *
 * Static HTML only: a Next.js twin would have to be built, which runs the project's own code with
 * SiteSense's privileges, so Next.js previews show the source-level result (the adapter's reading of
 * each page on the copy) without serving it. WordPress needs a staging site.
 *
 * Persistence (Phase E3): every preview is a `previews` row held by one worker under a lease and a
 * fencing token (packages/database/src/previews.ts). The build runs as a job on the Execution Fabric
 * (its writes are fenced on the job lease and on the preview's token); a worker killed mid-build is
 * replaced by a retry of the job on another worker. A served preview whose worker dies is adopted by
 * another worker: it moves the copy to a new folder name and serves it again when the copy is on its
 * own host, or re-creates the copy from the project; either way the copy must hash to the content the
 * audit saw, or the preview fails with the reason. Each worker's PreviewKeeper renews its leases,
 * stops serving previews it no longer holds, expires previews at their time limit, queues adoptions
 * and sweeps folders no active preview names.
 */
import { hostname } from "node:os";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { crawl } from "@sitesense/crawling";
import { runAuditAsync, type Finding } from "@sitesense/site-audit";
import {
  applyEdits, auditDiff, inside as insideRoot, closePreview, conflicts, copyToTwin, getAdapterFactory, getPreview, hashTwin, listPreviews, opPath, openPreview, confinedFetch, previewLimits,
  removeTwin, renameTwin, revealedPaths, sweepUnreferencedTwins, twinPath, twinsDir, type PatchOp,
} from "@sitesense/adapters";
import { roleHas } from "@sitesense/policies";
import type { Person } from "./publish";
import { RemediationError } from "./remediation";

export const REMEDIATION_PREVIEW_JOB = repo.REMEDIATION_PREVIEW_JOB;
const PREVIEWABLE = ["awaiting_approval", "approved"];
const brief = (f: Finding) => ({ checkId: f.checkId, severity: f.severity, title: f.title, urls: f.affectedUrls.slice(0, 5) });

/** How long a worker's hold on a preview lasts without renewal (SITESENSE_PREVIEW_LEASE_MS, 1 s to 10 min, default 30 s). */
export const previewLeaseMs = (env: NodeJS.ProcessEnv = process.env) => Math.max(1000, Math.min(600_000, Number(env.SITESENSE_PREVIEW_LEASE_MS) || 30_000));

const inside = (base: string, p: string) => { const b = resolve(base), d = resolve(p); return d !== b && insideRoot(b, d); };
const exists = async (p: string) => !!(await lstat(p).catch(() => null))?.isDirectory();

/** Previews this process is building or taking over right now (the keeper leaves them alone). */
const busy = new Set<string>();

class PreviewLost extends Error { constructor() { super("This worker no longer holds the preview (it was replaced, closed, expired or taken over)."); } }

/** Queues a preview. People with write access may ask; it never touches the real site. */
export async function requestPreview(db: Db, workspaceId: string, who: Person, id: string) {
  if (!roleHas(who.role, "project.write")) throw new RemediationError("You cannot preview changes in this workspace.", "forbidden");
  const r = await repo.getRemediation(db, workspaceId, id);
  if (!r) throw new RemediationError("Change not found.", "not-found");
  if (!PREVIEWABLE.includes(r.status)) throw new RemediationError("Only changes that are not yet applied can be previewed.", "conflict");
  if (r.adapter === "wordpress") throw new RemediationError("WordPress previews need a staging site: connect the staging site as its own website and propose the change there first.", "invalid");
  const { preview } = await repo.createPreviewRecord(db, workspaceId, { remediationId: id, fingerprint: r.fingerprint, requestedBy: who.id, ttlMs: previewLimits().ttlMs });
  await repo.updateRemediation(db, workspaceId, id, { preview: { status: "queued", previewId: preview.id, generation: 0, adoptions: 0, at: new Date().toISOString(), requestedBy: who.id } });
  await repo.audit(db, { workspaceId, actorKind: "user", actorId: who.id, action: "remediation.preview-request", target: `remediation:${id}`, data: { previewId: preview.id } });
  // Up to three attempts: a worker killed mid-build is replaced by another worker after the job's lease.
  return repo.enqueueJob(db, workspaceId, REMEDIATION_PREVIEW_JOB, { remediationId: id, previewId: preview.id }, { maxAttempts: 3, idempotencyKey: `remediation-preview:${preview.id}`, concurrencyKey: "remediation-preview", concurrencyLimit: previewLimits().max });
}

export interface PreviewContext {
  env?: NodeJS.ProcessEnv;
  maxPages?: number;
  signal?: AbortSignal;
  /** The worker running the job (the preview's holder). */
  workerId?: string;
  /** Fenced write on the job's lease (JobContext.fenced). */
  fenced?: <T>(fn: (tx: Db) => Promise<T>) => Promise<T>;
}

interface Hold { db: Db; ws: string; id: string; holder: string; generation: number; fenced?: PreviewContext["fenced"] }
/** A fenced write of the preview row (and its summary), inside the job's fence when there is one. */
async function write(h: Hold, set: Parameters<typeof repo.updatePreviewFenced>[5], summary?: Record<string, unknown>, how: "replace" | "patch" = "replace") {
  const run = (tx: Db) => repo.updatePreviewFenced(tx, h.ws, h.id, h.holder, h.generation, set, summary, how);
  const r = h.fenced ? await h.fenced(run) : await run(h.db);
  if (!r) throw new PreviewLost();
  return r;
}
async function end(h: Hold, status: "failed" | "unsupported" | "closed", reason: string, summary?: Record<string, unknown>) {
  const run = (tx: Db) => repo.endPreviewFenced(tx, h.ws, h.id, h.holder, h.generation, status, reason, summary);
  return h.fenced ? h.fenced(run) : run(h.db);
}

/** Job `remediation.preview`: builds a requested preview, or takes over one whose worker died (`adopt`). */
export async function previewRemediationJob(db: Db, job: { workspaceId: string; payload: unknown }, ctx: PreviewContext = {}) {
  const p = job.payload as { remediationId: string; previewId?: string; adopt?: { previewId: string; generation: number } };
  if (p.adopt) return adoptPreview(db, job.workspaceId, p.remediationId, p.adopt, ctx);
  let previewId = p.previewId;
  if (!previewId) {
    // A job queued before persistent previews existed: give it a record.
    const r = await repo.getRemediation(db, job.workspaceId, p.remediationId);
    if (!r) return { previewed: false };
    previewId = (await repo.createPreviewRecord(db, job.workspaceId, { remediationId: r.id, fingerprint: r.fingerprint, requestedBy: null, ttlMs: previewLimits(ctx.env).ttlMs })).preview.id;
    await repo.updateRemediation(db, job.workspaceId, r.id, { preview: { status: "queued", previewId, generation: 0, adoptions: 0, at: new Date().toISOString() } });
  }
  return buildPreview(db, job.workspaceId, p.remediationId, previewId, ctx);
}

async function buildPreview(db: Db, ws: string, id: string, previewId: string, ctx: PreviewContext) {
  const env = ctx.env ?? process.env;
  const me = ctx.workerId ?? `process-${process.pid}`;
  const host = hostname();
  const leaseMs = previewLeaseMs(env);
  const before0 = await repo.getPreviewRecord(db, ws, previewId);
  if (!before0 || !["queued", "building"].includes(before0.status)) return { previewed: false, reason: before0 ? `preview ${before0.status}` : "preview removed" };
  const row = await repo.claimPreviewForBuild(db, ws, previewId, me, host, leaseMs);
  if (!row) {
    // Another live worker holds it (its lease has not lapsed yet): retry the job later.
    throw new Error("Another worker is still building this preview; retrying after its lease.");
  }
  const h: Hold = { db, ws, id: previewId, holder: me, generation: row.generation, fenced: ctx.fenced };
  busy.add(previewId);
  await closeStaleLocal(db, me);
  const base = twinsDir(env);
  // A copy left by an earlier attempt of this build on this host (that worker died).
  if (before0.dir && before0.host === host && inside(base, before0.dir)) await removeTwin(base, before0.dir).catch(() => undefined);
  let dir: string | null = null;
  let served = false;
  try {
    const r = await repo.getRemediation(db, ws, id);
    if (!r || !PREVIEWABLE.includes(r.status)) { await end(h, "closed", "The change is no longer waiting to be applied."); return { previewed: false }; }
    if (r.fingerprint !== row.fingerprint) { await end(h, "closed", "The plan changed after the preview was requested."); return { previewed: false }; }
    const conn = r.connectionId ? await repo.getSiteConnectionById(db, ws, r.connectionId) : null;
    const site = await repo.getWebsite(db, ws, r.websiteId);
    const factory = conn ? getAdapterFactory(conn.kind) : undefined;
    if (!conn || !site || !factory || factory.location !== "folder" || typeof conn.config.root !== "string") {
      await end(h, "unsupported", "Previews need a project folder (static HTML or Next.js). WordPress needs a staging site.", { reason: "Previews need a project folder (static HTML or Next.js). WordPress needs a staging site." });
      return { previewed: false };
    }
    const limits = previewLimits(env);
    // The folder is named in the database before it exists, so a sweep never mistakes it for a leftover.
    dir = twinPath(base, id.slice(0, 8));
    await write(h, { dir }, { status: "building", previewId });
    try { await copyToTwin(conn.config.root, base, id.slice(0, 8), undefined, dir); } catch (e) { await end(h, "failed", (e as Error).message); return { previewed: false }; }
    const adapter = await factory.open({ ...conn.config, root: dir }, { siteUrl: site.url });
    const stale = await conflicts(adapter, r.edits, "before");
    if (stale.length) { await end(h, "failed", `The project changed since this plan was made (${stale.map((s) => s.label).join(", ")}). Propose the change again.`); return { previewed: false }; }
    const ops = r.ops as PatchOp[];
    const paths = [...new Set(ops.map(opPath).filter((x): x is string => !!x))];
    const pageStates = async () => Object.fromEntries(await Promise.all(paths.map(async (x) => {
      const s = await adapter.readPage(x);
      return [x, s ? { title: s.title, description: s.description, canonical: s.canonical, robots: s.robots, jsonLdTypes: s.jsonLdTypes } : null] as const;
    })));
    if (conn.kind !== "static") {
      const before = await pageStates();
      await applyEdits(adapter, r.edits);
      const after = await pageStates();
      const result = { kind: "source", note: `${factory.label} previews show how SiteSense reads each changed page on a copy of the project. The copy is not built or served: building runs the project's own code.`, pages: paths.map((x) => ({ path: x, before: before[x], after: after[x] })) };
      // Nothing is served, so nothing is held: the copy is deleted below.
      await write(h, { status: "ready", kind: "source", dir: null, holder: null, leaseUntil: null, result }, { status: "ready", fingerprint: r.fingerprint, ...result });
      return { previewed: true };
    }
    const preview = await openPreview(base, dir, { ...limits, id: previewId, generation: row.generation });
    served = true;
    const audit = async () => {
      const result = await crawl({ startUrl: `${preview.url}/`, maxPages: ctx.maxPages ?? Number(env.SITESENSE_PREVIEW_MAX_PAGES ?? 200), maxDepth: 10, concurrency: 4, perHostDelayMs: 0, allowPrivateNetwork: true, operatorConfigured: true, checkExternalLinks: false, retries: 0, timeoutMs: 10_000, fetchImpl: confinedFetch(preview.url), signal: ctx.signal });
      return { result, findings: await runAuditAsync(result) };
    };
    const before = await audit();
    await applyEdits(adapter, r.edits);
    const after = await audit();
    const contentHash = await hashTwin(dir);
    const diff = auditDiff(before.findings, after.findings, preview.url, preview.url, revealedPaths(before.result.pages, after.result.pages));
    const result = {
      kind: "served", pagesBefore: before.result.pages.length, pagesAfter: after.result.pages.length, findingsBefore: before.findings.length, findingsAfter: after.findings.length,
      resolved: diff.resolved.map(brief), introduced: diff.introduced.map(brief), revealed: diff.revealed.map(brief),
      note: "The copy is crawled on 127.0.0.1 only; links to other hosts, including the live site, are not followed.",
    };
    await write(h, { status: "ready", kind: "served", url: preview.url, port: preview.port, contentHash, expiresAt: preview.expiresAt, result, leaseMs },
      { status: "ready", url: preview.url, fingerprint: r.fingerprint, ...result });
    return { previewed: true };
  } catch (e) {
    if (!(e instanceof PreviewLost)) await end(h, "failed", (e as Error).message).catch(() => undefined);
    if (served) await closePreview(previewId).catch(() => undefined);
    served = false;
    return { previewed: false, reason: (e as Error).message };
  } finally {
    busy.delete(previewId);
    if (!served && dir) await removeTwin(base, dir).catch(() => undefined);
  }
}

/**
 * Takes over a ready preview whose worker stopped renewing it. Only one worker wins a generation.
 * Same host and folder still there: the folder is moved to a new name and served again ("re-adopted").
 * Otherwise the copy is made again from the project with the plan applied ("re-created"). Either way
 * the copy must hash to the content the audit saw; otherwise the preview fails with the reason.
 */
async function adoptPreview(db: Db, ws: string, id: string, adopt: { previewId: string; generation: number }, ctx: PreviewContext) {
  const env = ctx.env ?? process.env;
  const me = ctx.workerId ?? `process-${process.pid}`;
  const host = hostname();
  const leaseMs = previewLeaseMs(env);
  const old = await repo.getPreviewRecord(db, ws, adopt.previewId);
  if (!old) return { adopted: false, reason: "preview removed" };
  const row = await repo.claimPreviewForAdoption(db, ws, adopt.previewId, adopt.generation, me, host, leaseMs);
  if (!row) return { adopted: false, reason: "taken over by another worker, closed or expired" };
  const h: Hold = { db, ws, id: row.id, holder: me, generation: row.generation, fenced: ctx.fenced };
  busy.add(row.id);
  const base = twinsDir(env);
  let dir: string | null = null;
  let served = false;
  try {
    const r = await repo.getRemediation(db, ws, id);
    if (!r || !PREVIEWABLE.includes(r.status) || r.fingerprint !== row.fingerprint) { await end(h, "closed", "The change was applied, closed or re-planned since the preview was made."); return { adopted: false }; }
    const conn = r.connectionId ? await repo.getSiteConnectionById(db, ws, r.connectionId) : null;
    const site = await repo.getWebsite(db, ws, r.websiteId);
    const factory = conn ? getAdapterFactory(conn.kind) : undefined;
    if (!conn || !site || !factory || factory.location !== "folder" || typeof conn.config.root !== "string") { await end(h, "failed", "The website is no longer connected through a project folder."); return { adopted: false }; }
    const remaining = row.expiresAt.getTime() - Date.now();
    if (remaining <= 0) { await end(h, "closed", "The preview expired while it was being taken over."); return { adopted: false }; }
    dir = twinPath(base, id.slice(0, 8));
    await write(h, { dir });
    let mode: "re-adopted" | "re-created" | null = null;
    if (old.dir && old.host === host && inside(base, old.dir) && await exists(old.dir)) {
      try {
        await renameTwin(base, old.dir, dir);
        if (await hashTwin(dir) === row.contentHash) mode = "re-adopted";
        else await removeTwin(base, dir);
      } catch { await removeTwin(base, dir).catch(() => undefined); }
    }
    if (!mode) {
      await copyToTwin(conn.config.root, base, id.slice(0, 8), undefined, dir);
      const adapter = await factory.open({ ...conn.config, root: dir }, { siteUrl: site.url });
      const stale = await conflicts(adapter, r.edits, "before");
      if (stale.length) { await end(h, "failed", `The preview's worker stopped and the copy could not be made again: the project changed since this plan was made (${stale.map((s) => s.label).join(", ")}). Request a new preview.`); return { adopted: false }; }
      await applyEdits(adapter, r.edits);
      if (await hashTwin(dir) !== row.contentHash) { await end(h, "failed", "The preview's worker stopped and the copy made again differs from the one that was audited (the project changed). Request a new preview."); return { adopted: false }; }
      mode = "re-created";
      // The old copy is on this host but was not reused: delete it.
      if (old.dir && old.host === host && inside(base, old.dir)) await removeTwin(base, old.dir).catch(() => undefined);
    }
    const limits = previewLimits(env);
    const preview = await openPreview(base, dir, { max: limits.max, ttlMs: remaining, id: row.id, port: old.port, generation: row.generation });
    served = true;
    await write(h, { url: preview.url, port: preview.port, leaseMs }, { status: "ready", url: preview.url, takenOver: { at: new Date().toISOString(), mode, by: me, sameAddress: preview.port === old.port } }, "patch");
    await repo.audit(db, { workspaceId: ws, actorKind: "system", actorId: me, action: "remediation.preview-adopted", target: `remediation:${id}`, data: { previewId: row.id, generation: row.generation, mode, previousHolder: old.holder } });
    return { adopted: true, mode };
  } catch (e) {
    if (!(e instanceof PreviewLost)) {
      if ((e as { code?: string }).code === "refused" && /most allowed/.test((e as Error).message)) {
        // This process is full: hand it back at once so another worker can take it.
        await repo.releasePreviewLease(db, ws, row.id, me, row.generation).catch(() => undefined);
      } else await end(h, "failed", (e as Error).message).catch(() => undefined);
    }
    if (served) await closePreview(row.id).catch(() => undefined);
    served = false;
    return { adopted: false, reason: (e as Error).message };
  } finally {
    busy.delete(row.id);
    if (!served && dir) await removeTwin(base, dir).catch(() => undefined);
  }
}

/** Stops serving previews this process serves but no longer holds as ready (replaced, closed, expired, taken over). */
async function closeStaleLocal(db: Db, me: string) {
  const local = listPreviews().filter((p) => !busy.has(p.id));
  if (!local.length) return 0;
  const rows = new Map((await repo.previewsByIds(db, local.map((p) => p.id))).map((r) => [r.id, r]));
  let n = 0;
  for (const p of local) {
    const r = rows.get(p.id);
    if (!r || r.status !== "ready" || r.holder !== me || r.generation !== p.generation) { await closePreview(p.id); n++; }
  }
  return n;
}

// ---- PreviewKeeper ----------------------------------------------------------------------

export interface PreviewKeeperOptions { env?: NodeJS.ProcessEnv; intervalMs?: number; sweepEveryMs?: number; onError?: (e: Error) => void }

/**
 * One keeper per worker process. Each tick: renews this worker's preview leases and stops serving any
 * preview it no longer holds; hands back previews it holds but does not serve (a restarted process with
 * the same worker id); expires previews past their time limit and deletes their copies; queues an
 * adoption job for every ready preview whose holder stopped renewing; and (less often) deletes folders
 * in the twins folder that no active preview on this host names.
 */
export async function previewKeeperTick(db: Db, workerId: string, o: { env?: NodeJS.ProcessEnv; sweep?: boolean } = {}) {
  const env = o.env ?? process.env;
  const host = hostname();
  const base = twinsDir(env);
  const leaseMs = previewLeaseMs(env);
  const out = { renewed: 0, released: 0, closedLocally: 0, expired: 0, adoptionsQueued: 0, swept: 0 };
  const held = await repo.renewPreviewLeases(db, workerId, leaseMs);
  out.renewed = held.length;
  const heldReady = new Map(held.filter((x) => x.status === "ready").map((x) => [x.id, x]));
  for (const x of held) {
    if (busy.has(x.id)) continue;
    const local = getPreview(x.id);
    if (!local || local.generation !== x.generation) {
      // Held in the database but not served here (this worker id restarted): give it back for adoption.
      if (await repo.releasePreviewLease(db, x.workspaceId, x.id, workerId, x.generation)) out.released++;
    }
  }
  for (const p of listPreviews()) {
    if (busy.has(p.id)) continue;
    const x = heldReady.get(p.id);
    if (!x || x.generation !== p.generation) { await closePreview(p.id); out.closedLocally++; }
  }
  for (const r of await repo.expireDuePreviews(db, workerId)) {
    out.expired++;
    if (await closePreview(r.id)) continue;
    if (r.dir && r.host === host && inside(base, r.dir)) await removeTwin(base, r.dir).catch(() => undefined);
  }
  for (const a of await repo.adoptablePreviews(db)) {
    await repo.enqueueJob(db, a.workspaceId, REMEDIATION_PREVIEW_JOB, { remediationId: a.remediationId, adopt: { previewId: a.id, generation: a.generation } },
      { maxAttempts: 1, idempotencyKey: `remediation-preview-adopt:${a.id}:${a.generation}`, concurrencyKey: "remediation-preview", concurrencyLimit: previewLimits(env).max });
    out.adoptionsQueued++;
  }
  if (o.sweep) out.swept = await sweepUnreferencedTwins(base, await repo.activePreviewDirs(db, host));
  return out;
}

export function startPreviewKeeper(db: Db, workerId: string, o: PreviewKeeperOptions = {}) {
  const env = o.env ?? process.env;
  const every = o.intervalMs ?? Math.max(250, Math.floor(previewLeaseMs(env) / 3));
  const sweepEvery = o.sweepEveryMs ?? 60_000;
  let lastSweep = 0;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const tick = () => {
    const sweep = Date.now() - lastSweep >= sweepEvery;
    if (sweep) lastSweep = Date.now();
    running = previewKeeperTick(db, workerId, { env, sweep }).catch((e) => o.onError?.(e as Error));
    return running;
  };
  const timer = setInterval(() => { if (!stopped) void tick(); }, every);
  timer.unref();
  const first = tick();
  return {
    first,
    tick,
    /** Graceful stop: stop serving, delete this process's copies and end its leases so another worker adopts the previews at once. */
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
      for (const p of listPreviews()) if (!busy.has(p.id)) await closePreview(p.id);
      await repo.releasePreviewLeases(db, workerId).catch((e) => o.onError?.(e as Error));
    },
  };
}
