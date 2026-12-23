/**
 * SiteSense MCP server. Tools read the workspace of the API key that authenticated the connection and
 * are gated by the same scopes as the REST API (principalHas). Action tools only start what a key may
 * start anyway: a crawl (through AutoPilot policy) or a remediation proposal. Nothing here approves:
 * remediation and AutoPilot approvals need a person in the app. Every call, allowed or refused, is
 * written to the audit log.
 */
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { keywordReport } from "@sitesense/keyword-brain/report";
import { detectMovements, movementWindows } from "@sitesense/rank-sense";
import { propose, proposeRemediation, RANK_DROP_THRESHOLD, RANK_MIN_IMPRESSIONS, RemediationError } from "@sitesense/autopilot";
import { principalHas, type Permission } from "@sitesense/policies";

export const MCP_SERVER_NAME = "sitesense";
export const MCP_SERVER_VERSION = "0.1.0";
const MAX_OUTPUT = 100_000;

export interface McpAuth { workspaceId: string; keyId: string; scopes: string[] }
export interface McpOptions { transport: "stdio" | "http"; secretKey?: string }

export interface ToolSpec { name: string; title: string; permission: Permission; mutates: boolean; description: string }
export const TOOLS: ToolSpec[] = [
  { name: "websites_list", title: "List websites", permission: "project.read", mutates: false, description: "Websites in the workspace with their crawl settings." },
  { name: "crawls_list", title: "List crawls", permission: "audit.read", mutates: false, description: "Recent crawls, optionally for one website." },
  { name: "findings_list", title: "Audit findings of a crawl", permission: "audit.read", mutates: false, description: "Technical audit findings of one crawl, with evidence and affected URLs." },
  { name: "keywords_report", title: "Search Console keyword report", permission: "audit.read", mutates: false, description: "Queries and pages from stored Search Console data for a website: totals, comparison with the previous period, striking-distance queries." },
  { name: "rankings_movements", title: "Ranking movements", permission: "audit.read", mutates: false, description: "Queries whose average Search Console position moved over the last 7 days compared with the 7 before." },
  { name: "conversions_overview", title: "Conversions overview", permission: "audit.read", mutates: false, description: "First-party pageviews, events, visitors and goal conversions for a website over recent days." },
  { name: "remediations_list", title: "List website changes", permission: "audit.read", mutates: false, description: "Proposed and applied website changes (remediations) with their status." },
  { name: "crawl_start", title: "Start a crawl", permission: "crawl.run", mutates: true, description: "Requests a crawl of a website through AutoPilot. Policies and budgets decide whether it runs, waits for approval or is refused." },
  { name: "remediation_propose", title: "Propose a website change", permission: "project.write", mutates: true, description: "Plans a typed change (for example set-title, set-meta-description, set-image-alt) and stores it with its exact diff. It is applied only after an owner or admin approves it in SiteSense; this tool cannot approve." },
];

const uuid = z.string().uuid();
const opSchema = z.object({ kind: z.string() }).passthrough();
const SCHEMAS = {
  websites_list: z.object({}),
  crawls_list: z.object({ websiteId: uuid.optional() }),
  findings_list: z.object({ crawlId: uuid, severity: z.enum(["critical", "high", "medium", "low", "info"]).optional(), limit: z.number().int().min(1).max(500).optional() }),
  keywords_report: z.object({ websiteId: uuid, days: z.union([z.literal(7), z.literal(28), z.literal(90)]).optional() }),
  rankings_movements: z.object({ websiteId: uuid }),
  conversions_overview: z.object({ websiteId: uuid, days: z.number().int().min(1).max(90).optional() }),
  remediations_list: z.object({ websiteId: uuid.optional(), status: z.string().max(40).optional() }),
  crawl_start: z.object({ websiteId: uuid }),
  remediation_propose: z.object({ websiteId: uuid, ops: z.array(opSchema).min(1).max(50), findings: z.array(z.string().max(500)).max(100).optional(), title: z.string().max(200).optional() }),
} satisfies Record<string, z.ZodType>;
type ToolName = keyof typeof SCHEMAS;

const text = (v: unknown, isError = false) => {
  let s = JSON.stringify(v, null, 1);
  if (s.length > MAX_OUTPUT) s = `${s.slice(0, MAX_OUTPUT)}\n... (truncated; narrow the request)`;
  return { content: [{ type: "text" as const, text: s }], isError };
};
const summarize = (args: unknown) => { const s = JSON.stringify(args ?? {}); return s.length > 2000 ? `${s.slice(0, 2000)}...` : s; };

class ToolError extends Error {}

async function run(db: Db, auth: McpAuth, opts: McpOptions, name: ToolName, a: Record<string, unknown>): Promise<unknown> {
  const ws = auth.workspaceId;
  const principal = { kind: "api_key" as const, id: auth.keyId, scopes: auth.scopes };
  const site = async (id: string) => { const s = await repo.getWebsite(db, ws, id); if (!s) throw new ToolError("Website not found."); return s; };
  switch (name) {
    case "websites_list":
      return (await repo.listWebsites(db, ws)).map((w) => ({ id: w.id, url: w.url, projectId: w.projectId, crawlMaxPages: w.crawlMaxPages, recrawlIntervalHours: w.recrawlIntervalHours }));
    case "crawls_list":
      return (await repo.listCrawls(db, ws, a.websiteId as string | undefined, 50)).map(({ checkpoint: _c, robotsTxt: _r, ...c }) => c);
    case "findings_list": {
      const crawl = await repo.getCrawl(db, ws, a.crawlId as string);
      if (!crawl) throw new ToolError("Crawl not found.");
      const rows = await repo.listFindings(db, ws, crawl.id, { severity: a.severity as string | undefined });
      return { crawlId: crawl.id, total: rows.length, findings: rows.slice(0, (a.limit as number | undefined) ?? 100).map((f) => ({ checkId: f.checkId, severity: f.severity, title: f.title, state: f.state, affectedUrls: f.affectedUrls.slice(0, 20), evidence: f.evidence, remediation: f.remediation, fingerprint: f.fingerprint })), provenance: { source: "sitesense.site-audit", certainty: "verified" } };
    }
    case "keywords_report": {
      const s = await site(a.websiteId as string);
      const r = await keywordReport(db, ws, s.id, (a.days as number | undefined) ?? 28);
      if (!r) return { websiteId: s.id, data: null, note: "No Search Console data is stored for this website." };
      return { websiteId: s.id, current: r.current, previous: r.previous, totals: r.totals, queries: r.queries.slice(0, 50), pages: r.pages.slice(0, 50), striking: r.striking.slice(0, 25), provenance: { source: "google.search-console", certainty: "verified" } };
    }
    case "rankings_movements": {
      const s = await site(a.websiteId as string);
      const cov = await repo.gscCoverage(db, ws, s.id);
      if (!cov.last || !cov.first) return { websiteId: s.id, movements: [], note: "No Search Console data is stored for this website." };
      const w = movementWindows(cov.last, 7);
      if (cov.first > w.previous.from) return { websiteId: s.id, movements: [], note: "Fewer than 14 days of data." };
      const days = await repo.gscQueryDaily(db, ws, s.id, w.previous.from, w.current.to);
      return { websiteId: s.id, windows: w, movements: detectMovements(days, cov.last, { threshold: RANK_DROP_THRESHOLD, minImpressions: RANK_MIN_IMPRESSIONS }).slice(0, 100) };
    }
    case "conversions_overview": {
      const s = await site(a.websiteId as string);
      const cs = await repo.getConversionSite(db, ws, s.id);
      if (!cs) return { websiteId: s.id, data: null, note: "Conversion tracking is not set up for this website." };
      const to = new Date(), from = new Date(to.getTime() - ((a.days as number | undefined) ?? 28) * 86_400_000);
      const goals = await repo.listGoals(db, ws, cs.id);
      const o = await repo.conversionOverview(db, ws, cs.id, { from, to });
      const counts = await repo.goalCounts(db, ws, cs.id, goals, { from, to });
      return { websiteId: s.id, from, to, pageviews: o.pageviews, events: o.events, visitors: o.visitors, pages: o.pages, referrers: o.referrers, goals: goals.map((g, i) => ({ name: g.name, kind: g.kind, match: g.match, ...counts[i] })) };
    }
    case "remediations_list":
      return (await repo.listRemediations(db, ws, { websiteId: a.websiteId as string | undefined, statuses: a.status ? [a.status as repo.RemediationStatus] : undefined, limit: 100 }))
        .map((r) => ({ id: r.id, websiteId: r.websiteId, title: r.title, status: r.status, adapter: r.adapter, fingerprint: r.fingerprint, edits: r.edits.map((e) => e.label), error: r.error, updatedAt: r.updatedAt }));
    case "crawl_start": {
      const s = await site(a.websiteId as string);
      const act = await propose(db, { workspaceId: ws, projectId: s.projectId, operation: "crawl.website", input: { websiteId: s.id }, trigger: "api", principal });
      return { actionId: act.id, status: act.status, authorization: act.authorization };
    }
    case "remediation_propose": {
      try {
        const r = await proposeRemediation(db, ws, principal, { websiteId: a.websiteId as string, ops: a.ops, findings: a.findings as string[] | undefined, title: a.title as string | undefined }, { secretKey: opts.secretKey ?? "" });
        return { id: r.remediation.id, status: r.remediation.status, existing: r.existing, fingerprint: r.remediation.fingerprint, edits: r.remediation.edits.map((e) => ({ label: e.label, before: e.before, after: e.after })), refused: r.remediation.refused, note: "An owner or admin must approve this change in SiteSense before anything is written." };
      } catch (e) {
        if (e instanceof RemediationError) throw new ToolError(e.message);
        throw e;
      }
    }
  }
}

/** One MCP server instance for one authenticated API key. */
export function createSiteSenseMcpServer(db: Db, auth: McpAuth, opts: McpOptions): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, {
    instructions: "SiteSense tools for one workspace. Read tools return stored data with its source. crawl_start and remediation_propose only request work: policies, budgets and a person's approval in SiteSense decide what runs. No tool can approve.",
  });
  const principal = { kind: "api_key" as const, id: auth.keyId, scopes: auth.scopes };
  for (const t of TOOLS) {
    const name = t.name as ToolName;
    server.registerTool(t.name, {
      title: t.title,
      description: `${t.description} Requires scope ${t.permission}.`,
      inputSchema: SCHEMAS[name],
      annotations: { readOnlyHint: !t.mutates, destructiveHint: false, idempotentHint: !t.mutates, openWorldHint: false },
    }, async (args: Record<string, unknown>) => {
      const audit = (outcome: string, extra: Record<string, unknown> = {}) => repo.audit(db, { workspaceId: auth.workspaceId, actorKind: "api_key", actorId: auth.keyId, action: "mcp.tool", target: `mcp:${t.name}`, data: { transport: opts.transport, outcome, args: summarize(args), ...extra } });
      if (!principalHas(principal, t.permission)) {
        await audit("denied", { permission: t.permission });
        return text({ error: `API key lacks scope ${t.permission}` }, true);
      }
      try {
        const result = await run(db, auth, opts, name, args);
        await audit("ok");
        return text(result);
      } catch (e) {
        const message = e instanceof ToolError ? e.message : "Internal error";
        await audit("error", { error: (e as Error).message.slice(0, 500) });
        return text({ error: message }, true);
      }
    });
  }
  return server;
}

/** Resolves an API key to the auth of an MCP connection, or null. */
export async function authenticateApiKey(db: Db, token: string): Promise<McpAuth | null> {
  const key = await repo.verifyApiKey(db, token);
  return key ? { workspaceId: key.workspaceId, keyId: key.id, scopes: key.scopes } : null;
}
