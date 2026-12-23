/**
 * Typed operations: the ONLY things AutoPilot can execute. Agents cannot run
 * shell commands or arbitrary code; they can only propose one of these, with
 * validated input, subject to the policy engine.
 */
import { createHash } from "node:crypto";
import { crawl, DEFAULT_USER_AGENT, robotsDirectives, type CrawlPage, type CrawlResult } from "@sitesense/crawling";
import { runAuditAsync } from "@sitesense/site-audit";
import { analyzeDuplicates } from "@sitesense/duplicate-sense";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import type { BudgetKind, Risk } from "@sitesense/policies";
import { crawlCompetitor, recordWebsiteBacklinks } from "./competitor-ops";
import { syncSearchConsole } from "./gsc-ops";
import { collectGithub } from "./github-ops";
import { createLogger, sameSite } from "@sitesense/core";
import { createRenderer, RendererUnavailableError, type Renderer } from "@sitesense/renderer";

const log = createLogger({ component: "crawl" });

export interface OpContext {
  db: Db;
  workspaceId: string;
  actionId: string;
  signal?: AbortSignal;
  heartbeat?: () => Promise<void>;
  /** Result stored by a previous attempt of the same action (for resumption). */
  previousResult?: Record<string, unknown> | null;
  saveProgress: (partial: Record<string, unknown>) => Promise<void>;
}

export interface Operation<I = any, R extends Record<string, unknown> = Record<string, unknown>> {
  type: string;
  agent: string;
  mutates: boolean;
  risk: Risk;
  title: (input: I) => string;
  expectedResult: string;
  validate: (input: unknown) => I;
  cost: (db: Db, workspaceId: string, input: I) => Promise<Partial<Record<BudgetKind, number>>>;
  targets: (input: I) => string[];
  run: (ctx: OpContext, input: I) => Promise<R>;
  verify: (ctx: OpContext, input: I, result: R) => Promise<{ ok: boolean; detail: string }>;
  /** Optional Execution Fabric rate quota for the job that runs this action: at most `limit` starts per `periodMs` per key. */
  rate?: (input: I) => { key: string; limit: number; periodMs: number };
}

const uuidRe = /^[0-9a-f-]{36}$/i;

/** Rebuild a CrawlResult from persisted rows so analysis never depends on process memory. */
export async function loadCrawlResult(db: Db, workspaceId: string, crawlId: string): Promise<CrawlResult> {
  const c = await repo.getCrawl(db, workspaceId, crawlId);
  if (!c) throw new Error(`Crawl ${crawlId} not found`);
  const pages = (await repo.allPageSnapshots(db, workspaceId, crawlId)).map((r) => r.snapshot as CrawlPage);
  const links = (await repo.allLinks(db, workspaceId, crawlId)).map((l) => ({ from: l.fromUrl, to: l.toUrl, internal: l.internal, nofollow: l.nofollow, text: l.anchorText ?? "" }));
  const external = (c.checkpoint as { external?: CrawlResult["external"] } | null)?.external ?? [];
  return {
    startUrl: c.startUrl, origin: new URL(c.startUrl).origin, robots: (c.robotsTxt as CrawlResult["robots"]) ?? null, robotsStatus: c.robotsStatus,
    sitemapUrls: c.sitemapUrls, sitemapErrors: c.sitemapErrors, pages, links, external,
    stoppedReason: (c.stoppedReason as CrawlResult["stoppedReason"]) ?? "complete",
    rendered: { pages: pages.filter((p) => p.rendering).length, failed: pages.filter((p) => p.rendering?.error).length }, startedAt: c.startedAt?.toISOString() ?? "", finishedAt: c.finishedAt?.toISOString() ?? "",
  };
}

/** Audit + duplicate analysis over a stored crawl. Deterministic and idempotent. */
export async function analyzeCrawl(db: Db, workspaceId: string, crawlId: string) {
  const c = await repo.getCrawl(db, workspaceId, crawlId);
  if (!c) throw new Error(`Crawl ${crawlId} not found`);
  const result = await loadCrawlResult(db, workspaceId, crawlId);
  const findings = await runAuditAsync(result);
  await repo.deleteFindingsForCrawl(db, workspaceId, crawlId);
  const saved = await repo.saveFindings(db, workspaceId, c.websiteId, crawlId, findings);

  const htmlPages = result.pages.filter((p) => p.extract && p.status === 200);
  const internalEdges = result.links.filter((l) => l.internal).map((l) => [l.from, l.to] as [string, string]);
  const dup = analyzeDuplicates(htmlPages.map((p) => ({ url: p.finalUrl, blocks: p.extract!.blocks, canonical: p.extract!.canonicals[0] ? new URL(p.extract!.canonicals[0], p.finalUrl).toString() : null })), internalEdges);
  const inl = new Map<string, number>(), outI = new Map<string, number>(), outE = new Map<string, number>();
  for (const l of result.links) {
    if (l.internal && l.from !== l.to) inl.set(l.to, (inl.get(l.to) ?? 0) + 1);
    (l.internal ? outI : outE).set(l.from, ((l.internal ? outI : outE).get(l.from) ?? 0) + 1);
  }
  await repo.saveDuplicateAnalysis(db, workspaceId, crawlId,
    dup.clusters.map((cl) => ({ clusterKey: cl.id, kind: cl.kind, urls: cl.urls, maxSimilarity: cl.maxSimilarity, canonicalCandidate: cl.canonicalCandidate, canonicalReason: cl.canonicalReason })),
    dup.pages.map((s) => ({ url: s.url, contentWords: s.contentWords, matchedWords: s.matchedWords, duplicatePercent: s.duplicatePercent, pagePower: dup.pageRank[s.url] ?? 0, inlinks: inl.get(s.url) ?? 0, outlinksInternal: outI.get(s.url) ?? 0, outlinksExternal: outE.get(s.url) ?? 0, skipped: s.skipped })));
  return { findings: saved, duplicateClusters: dup.clusters.length, boilerplateBlocks: dup.boilerplateBlocks };
}

const pageRow = (workspaceId: string, crawlId: string, p: CrawlPage) => ({
  workspaceId, crawlId, url: p.url, finalUrl: p.finalUrl, status: p.status, finalStatus: p.finalStatus, depth: p.depth, via: p.via,
  title: p.extract?.title ?? null, metaDescription: p.extract?.metaDescription ?? null, canonical: p.extract?.canonicals[0] ?? null,
  metaRobots: p.extract?.metaRobots ?? null, wordCount: p.extract?.wordCount ?? null, bytes: p.bytes, fetchMs: p.fetchMs, contentType: p.contentType,
  blockedByRobots: p.blockedByRobots, error: p.error, contentHash: p.extract ? createHash("sha256").update(p.extract.text).digest("hex") : null, snapshot: p,
});

export const crawlWebsite: Operation<{ websiteId: string }, { crawlId: string; pages: number; findings?: unknown; stoppedReason?: string }> = {
  type: "crawl.website",
  agent: "crawl-agent",
  mutates: false, // reads a website the workspace connected; changes only SiteSense's own data
  risk: "low",
  title: () => "Crawl and audit website",
  expectedResult: "A completed crawl with stored pages, links, audit findings and duplicate analysis",
  validate: (input) => {
    const i = input as { websiteId?: unknown };
    if (typeof i?.websiteId !== "string" || !uuidRe.test(i.websiteId)) throw new Error("websiteId must be a UUID");
    return { websiteId: i.websiteId };
  },
  cost: async (db, ws, input) => {
    const w = await repo.getWebsite(db, ws, input.websiteId);
    return { crawl_pages: w?.crawlMaxPages ?? 0, ...(w?.renderJs ? { render_pages: Math.min(w.renderMaxPages, w.crawlMaxPages) } : {}) };
  },
  targets: (i) => [`website:${i.websiteId}`],
  async run(ctx, input) {
    const { db, workspaceId } = ctx;
    const site = await repo.getWebsite(db, workspaceId, input.websiteId);
    if (!site) throw new Error("Website not found in this workspace");

    // Resume an interrupted crawl from its checkpoint if a previous attempt got that far.
    let crawlId = ctx.previousResult?.crawlId as string | undefined;
    let existing = crawlId ? await repo.getCrawl(db, workspaceId, crawlId) : null;
    if (!existing || existing.status === "failed" || existing.status === "cancelled") {
      existing = await repo.createCrawl(db, workspaceId, site.id, site.url);
      crawlId = existing.id;
    }
    await ctx.saveProgress({ crawlId });
    const id = crawlId!;
    if (existing.status !== "succeeded") {
      await repo.updateCrawl(db, workspaceId, id, { status: "running", startedAt: existing.startedAt ?? new Date(), error: null });
      const cp = existing.checkpoint as { frontier?: unknown[]; visited?: string[]; pagesDone?: number } | null;
      let buffer: CrawlPage[] = [];
      const flush = async () => {
        const b = buffer;
        buffer = [];
        await repo.insertPages(db, b.map((p) => pageRow(workspaceId, id, p)));
      };
      // Optional JavaScript rendering. Without Chromium the crawl still runs, parsing pages as fetched.
      let renderer: Renderer | null = null;
      let rendering: { requested: true; available: boolean; reason?: string; rendered: number; failed: number } | null = null;
      if (site.renderJs) {
        try {
          renderer = await createRenderer({ allowPrivateNetwork: site.allowPrivateNetwork, userAgent: DEFAULT_USER_AGENT });
          rendering = { requested: true, available: true, rendered: 0, failed: 0 };
        } catch (e) {
          const reason = e instanceof RendererUnavailableError ? e.message : (e as Error).message;
          log.warn("render.unavailable", { websiteId: site.id, reason });
          rendering = { requested: true, available: false, reason, rendered: 0, failed: 0 };
        }
      }
      try {
        const res = await crawl({
          render: renderer ? { render: (url, html) => renderer!.render(url, html), maxPages: Math.min(site.renderMaxPages, site.crawlMaxPages) } : undefined,
          startUrl: site.url,
          maxPages: site.crawlMaxPages,
          maxDepth: site.crawlMaxDepth,
          perHostDelayMs: site.crawlDelayMs,
          allowPrivateNetwork: site.allowPrivateNetwork,
          checkExternalLinks: true,
          maxExternalChecks: 200,
          signal: ctx.signal,
          resume: cp?.frontier && cp.visited ? (cp as never) : undefined,
          onPage: async (p) => {
            buffer.push(p);
            if (buffer.length >= 20) await flush();
          },
          onCheckpoint: async (c) => {
            await flush();
            await repo.updateCrawl(db, workspaceId, id, { checkpoint: c, pagesCrawled: c.pagesDone });
            await ctx.heartbeat?.();
          },
        });
        await flush();
        if (res.stoppedReason === "cancelled") {
          await repo.updateCrawl(db, workspaceId, id, { status: "cancelled", stoppedReason: "cancelled", finishedAt: new Date() });
          throw new Error("Crawl cancelled");
        }
        // Links are written once at the end (a resumed crawl re-derives them from stored pages).
        const pagesSoFar = (await repo.allPageSnapshots(db, workspaceId, id)).map((r) => r.snapshot as CrawlPage);
        const linkRows = pagesSoFar.flatMap((p) => (p.extract?.links ?? []).filter((l) => l.url).map((l) => ({
          workspaceId, crawlId: id, fromUrl: p.finalUrl, toUrl: l.url!, internal: sameSite(l.url!, site.url),
          nofollow: l.nofollow || robotsDirectives(p.extract?.metaRobots, p.headers["x-robots-tag"]).nofollow, anchorText: l.text,
          targetStatus: pagesSoFar.find((q) => q.url === l.url)?.finalStatus ?? res.external.find((e) => e.url === l.url)?.status ?? null,
        })));
        await repo.insertLinks(db, linkRows);
        await recordWebsiteBacklinks(db, workspaceId, site, id, pagesSoFar);
        await repo.consumeBudget(db, workspaceId, "crawl_pages", Math.min(pagesSoFar.length, site.crawlMaxPages));
        if (rendering) {
          rendering.rendered = pagesSoFar.filter((p) => p.rendering).length;
          rendering.failed = pagesSoFar.filter((p) => p.rendering?.error).length;
          if (res.rendered.pages) await repo.consumeBudget(db, workspaceId, "render_pages", res.rendered.pages);
        }
        await repo.updateCrawl(db, workspaceId, id, {
          rendering,
          status: "succeeded", stoppedReason: res.stoppedReason, pagesCrawled: pagesSoFar.length, robotsStatus: res.robotsStatus, robotsTxt: res.robots,
          sitemapUrls: res.sitemapUrls, sitemapErrors: res.sitemapErrors, finishedAt: new Date(), checkpoint: { external: res.external },
        });
      } catch (e) {
        await flush().catch(() => undefined);
        const msg = (e as Error).message;
        if (msg !== "Crawl cancelled") await repo.updateCrawl(db, workspaceId, id, { status: "failed", error: msg, rendering });
        throw e;
      } finally {
        await renderer?.close().catch(() => undefined);
      }
    }
    const analysis = await analyzeCrawl(db, workspaceId, id);
    const c = await repo.getCrawl(db, workspaceId, id);
    return { crawlId: id, pages: c?.pagesCrawled ?? 0, stoppedReason: c?.stoppedReason ?? undefined, findings: analysis.findings, duplicateClusters: analysis.duplicateClusters };
  },
  async verify(ctx, _input, result) {
    const c = await repo.getCrawl(ctx.db, ctx.workspaceId, result.crawlId);
    const stored = (await repo.listPages(ctx.db, ctx.workspaceId, result.crawlId, { limit: 1 })).total;
    if (!c || c.status !== "succeeded") return { ok: false, detail: `Crawl status is ${c?.status ?? "missing"}` };
    if (stored === 0) return { ok: false, detail: "No pages were stored" };
    if (stored !== c.pagesCrawled) return { ok: false, detail: `Stored pages (${stored}) differ from crawl count (${c.pagesCrawled})` };
    return { ok: true, detail: `${stored} pages stored; crawl succeeded` };
  },
};

export const reanalyzeCrawl: Operation<{ crawlId: string }> = {
  type: "audit.reanalyze",
  agent: "seo-audit-agent",
  mutates: false,
  risk: "none",
  title: () => "Re-run audit and duplicate analysis on a stored crawl",
  expectedResult: "Findings and duplicate clusters regenerated from stored crawl data",
  validate: (input) => {
    const i = input as { crawlId?: unknown };
    if (typeof i?.crawlId !== "string" || !uuidRe.test(i.crawlId)) throw new Error("crawlId must be a UUID");
    return { crawlId: i.crawlId };
  },
  cost: async () => ({}),
  targets: (i) => [`crawl:${i.crawlId}`],
  run: async (ctx, input) => ({ crawlId: input.crawlId, ...(await analyzeCrawl(ctx.db, ctx.workspaceId, input.crawlId)) }),
  verify: async (ctx, input) => {
    const c = await repo.getCrawl(ctx.db, ctx.workspaceId, input.crawlId);
    return c ? { ok: true, detail: "Analysis stored" } : { ok: false, detail: "Crawl missing" };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const OPERATIONS: Record<string, Operation<any, any>> = { [crawlWebsite.type]: crawlWebsite, [reanalyzeCrawl.type]: reanalyzeCrawl, [crawlCompetitor.type]: crawlCompetitor, [syncSearchConsole.type]: syncSearchConsole, [collectGithub.type]: collectGithub };
