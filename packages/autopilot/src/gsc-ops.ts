/**
 * Search Console sync: reads Search Analytics rows (date, query, page) for a connection's property and
 * stores them with provenance "observed, Google Search Console". Read-only towards Google.
 *
 * Quotas: Google allows 1,200 queries per minute per site and per user. A sync paces its own requests
 * (GSC_MIN_INTERVAL_MS apart, so at most 300 per minute), stops after GSC_MAX_REQUESTS pages, and the
 * Execution Fabric starts at most GSC_SYNCS_PER_DAY syncs per connection a day. Quota errors from
 * Google (HTTP 429, rateLimitExceeded, quotaExceeded) fail the attempt so the queue retries with backoff.
 */
import * as repo from "@sitesense/database";
import {
  GSC_PROVIDER, querySearchAnalytics, searchConsoleAccessToken, searchConsoleSettings, SearchConsoleError, type AnalyticsRow,
} from "@sitesense/integrations";
import type { Operation, OpContext } from "./operations";
import { checkRankMovements } from "./rank-ops";
import { createLogger } from "@sitesense/core";

const log = createLogger({ component: "gsc-sync" });

const uuidRe = /^[0-9a-f-]{36}$/i;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

/** Rows per request; Google's maximum is 25,000. */
export const GSC_ROW_LIMIT = 25_000;
/** Requests per sync at most (each a page of rows). */
export const GSC_MAX_REQUESTS = 40;
export const GSC_MIN_INTERVAL_MS = 200;
export const GSC_SYNCS_PER_DAY = 24;
/** Search Analytics keeps 16 months of data. */
export const GSC_MAX_DAYS = 480;

/** Tunables, replaceable in tests. */
export const gscTuning = { rowLimit: GSC_ROW_LIMIT, maxRequests: GSC_MAX_REQUESTS, minIntervalMs: GSC_MIN_INTERVAL_MS };

/** Today's date in Pacific Time (Search Console reports days in PT). */
export function pacificToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Default range: the 28 days ending 3 days ago (final data is usually complete after 2 to 3 days). */
export function defaultGscRange(now = new Date()) {
  const endDate = addDays(pacificToday(now), -3);
  return { startDate: addDays(endDate, -27), endDate };
}

interface SyncInput { connectionId: string; startDate: string; endDate: string }

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

function toRow(r: AnalyticsRow) {
  const [date, query, page] = r.keys;
  if (!date || !dateRe.test(date) || query === undefined || page === undefined) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return { date, query, page, clicks: Math.round(n(r.clicks)), impressions: Math.round(n(r.impressions)), ctr: n(r.ctr), position: n(r.position) };
}

function providerContext(ctx: OpContext) {
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set, so the Search Console authorization cannot be read");
  return { db: ctx.db, workspaceId: ctx.workspaceId, secretKey };
}

export const syncSearchConsole: Operation<SyncInput, { syncId: string; rows: number; requests: number; siteUrl: string; truncated: boolean; rankDrops: number | null }> = {
  type: "gsc.sync",
  agent: "search-data-agent",
  mutates: false, // reads Google's data; changes only SiteSense's own records
  risk: "low",
  title: (i) => `Sync Search Console data ${i.startDate} to ${i.endDate}`,
  expectedResult: "Clicks, impressions, CTR and position per day, query and page, stored as reported by Google",
  validate: (input) => {
    const i = input as Partial<SyncInput>;
    if (typeof i?.connectionId !== "string" || !uuidRe.test(i.connectionId)) throw new Error("connectionId must be a UUID");
    const range = i.startDate === undefined && i.endDate === undefined ? defaultGscRange() : { startDate: String(i.startDate), endDate: String(i.endDate) };
    if (!dateRe.test(range.startDate) || !dateRe.test(range.endDate)) throw new Error("startDate and endDate must be YYYY-MM-DD");
    if (range.endDate < range.startDate) throw new Error("endDate must be on or after startDate");
    if (range.endDate > pacificToday()) throw new Error("endDate cannot be in the future");
    if (range.startDate < addDays(pacificToday(), -GSC_MAX_DAYS)) throw new Error("Search Console keeps about 16 months of data; choose a later startDate");
    return { connectionId: i.connectionId, ...range };
  },
  cost: async () => ({ api_calls: gscTuning.maxRequests }),
  targets: (i) => [`integration:${i.connectionId}`],
  rate: (i) => ({ key: `gsc:${i.connectionId}`, limit: GSC_SYNCS_PER_DAY, periodMs: 86_400_000 }),
  async run(ctx, input) {
    const { db, workspaceId } = ctx;
    const row = (await repo.listIntegrations(db, workspaceId, GSC_PROVIDER)).find((r) => r.id === input.connectionId);
    if (!row || row.status === "revoked") throw new Error("Search Console connection not found in this workspace");
    if (row.status !== "connected") throw new Error(`The Search Console connection is ${row.status}; turn it on or connect again`);
    const settings = searchConsoleSettings(row.config);
    if (!settings.siteUrl) throw new Error("Choose a Search Console property for this connection first");
    const pctx = providerContext(ctx);

    const prevId = ctx.previousResult?.syncId as string | undefined;
    if (prevId) {
      const prev = await repo.getGscSync(db, workspaceId, prevId);
      if (prev?.status === "running") await repo.finishGscSync(db, workspaceId, prevId, { status: "failed", rows: prev.rows, requests: prev.requests, error: "Interrupted; retried as a new sync" });
    }
    const sync = await repo.createGscSync(db, workspaceId, { integrationId: row.id, siteUrl: settings.siteUrl, startDate: input.startDate, endDate: input.endDate });
    await ctx.saveProgress({ syncId: sync.id });
    let rows = 0;
    let requests = 0;
    let truncated = false;
    try {
      for (let startRow = 0; ; startRow += gscTuning.rowLimit) {
        if (requests >= gscTuning.maxRequests) { truncated = true; break; }
        if (requests > 0) await sleep(gscTuning.minIntervalMs, ctx.signal);
        const token = await searchConsoleAccessToken(pctx, row.id);
        requests++;
        const page = await querySearchAnalytics(token, settings.siteUrl, {
          startDate: input.startDate, endDate: input.endDate, dimensions: ["date", "query", "page"], rowLimit: gscTuning.rowLimit, startRow, dataState: "final",
        });
        const parsed = page.map(toRow).filter((r): r is NonNullable<typeof r> => r !== null);
        await repo.upsertGscRows(db, workspaceId, { integrationId: row.id, websiteId: settings.websiteId, siteUrl: settings.siteUrl, syncId: sync.id, fetchedAt: new Date() }, parsed);
        rows += parsed.length;
        await ctx.heartbeat?.();
        if (page.length < gscTuning.rowLimit) break;
      }
      await repo.consumeBudget(db, workspaceId, "api_calls", requests);
      await repo.finishGscSync(db, workspaceId, sync.id, { status: "succeeded", rows, requests });
      await repo.recordIntegrationUse(db, workspaceId, row.id, { ok: true });
      // Rank drop notifications must not turn a stored sync into a failure (a retry would refetch everything).
      let rankDrops: number | null = null;
      if (settings.websiteId) {
        try { rankDrops = (await checkRankMovements(db, workspaceId, settings.websiteId)).drops.length; }
        catch (e) { log.warn("rank.check-failed", { error: (e as Error).message, websiteId: settings.websiteId }); }
      }
      return { syncId: sync.id, rows, requests, siteUrl: settings.siteUrl, truncated, rankDrops };
    } catch (e) {
      const msg = (e as Error).message;
      await repo.consumeBudget(db, workspaceId, "api_calls", requests);
      await repo.finishGscSync(db, workspaceId, sync.id, { status: "failed", rows, requests, error: msg.slice(0, 1000) });
      if (!(e instanceof SearchConsoleError && e.code === "reconnect")) await repo.recordIntegrationUse(db, workspaceId, row.id, { ok: false, error: msg });
      throw e;
    }
  },
  async verify(ctx, _input, result) {
    const s = await repo.getGscSync(ctx.db, ctx.workspaceId, result.syncId);
    if (!s || s.status !== "succeeded") return { ok: false, detail: `Sync status is ${s?.status ?? "missing"}` };
    const stored = await repo.countGscRowsOfSync(ctx.db, ctx.workspaceId, s.id);
    if (stored !== s.rows) return { ok: false, detail: `Stored rows (${stored}) differ from rows received (${s.rows})` };
    const note = result.truncated ? ` Stopped after ${result.requests} requests; sync a shorter range for the rest.` : "";
    return { ok: true, detail: s.rows ? `${s.rows} rows for ${s.siteUrl} stored as reported by Google Search Console.${note}` : `Google reported no rows for ${s.siteUrl} in this range.` };
  },
};
