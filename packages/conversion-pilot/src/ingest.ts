/**
 * ConversionPilot ingestion and management. `collect` handles the public endpoint other websites
 * post to; it is written against the standard Request/Response so it can be tested without Next.js.
 *
 * Order of checks in `collect` (cheapest and most privacy-protective first): body size, Do Not
 * Track / Global Privacy Control, automated clients, per-address rate limit, payload, site key,
 * origin, per-site rate limit, then storage. The client address is used only as a rate-limit key
 * (stored as a SHA-256 in rate_limits, which expire); it is never stored with an event.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import {
  assignVariant, computeFunnel, EXPERIMENT_KEY_RE, isBotUserAgent, MAX_PAYLOAD_BYTES, normalizeOrigin, optedOut, parseCollectPayload,
  TRACKING_SCRIPT, twoProportionTest, validateStep, VARIANT_RE, type StepMatch,
} from "./index";

export const COLLECT_LIMITS = {
  /** Requests per client address per minute, whatever the site. */
  perAddress: { limit: 240, windowMs: 60_000 },
  /** Stored events per site per minute. */
  perSite: { limit: 3000, windowMs: 60_000 },
};

export interface CollectOptions {
  /** Client address for rate limiting only. */
  ip: string;
  limits?: typeof COLLECT_LIMITS;
}

const corsHeaders = (origin: string) => ({ "access-control-allow-origin": origin, vary: "Origin" });

function reply(status: number, extra: Record<string, string> = {}, message?: string) {
  const headers: Record<string, string> = { "cache-control": "no-store", ...extra };
  if (message) headers["content-type"] = "application/json";
  return new Response(message ? JSON.stringify({ error: message }) : null, { status, headers });
}

async function readLimited(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** POST /api/collect. */
export async function collect(db: Db, req: Request, opts: CollectOptions): Promise<Response> {
  const limits = opts.limits ?? COLLECT_LIMITS;
  const body = await readLimited(req, MAX_PAYLOAD_BYTES);
  if (body === null) return reply(413, {}, `Payloads are limited to ${MAX_PAYLOAD_BYTES} bytes`);
  const origin = req.headers.get("origin") ?? "";
  // Opted-out and automated requests are answered like stored ones and leave no trace.
  if (optedOut(req.headers)) return reply(204, { "x-sitesense-dropped": "opt-out" });
  if (isBotUserAgent(req.headers.get("user-agent"))) return reply(204, { "x-sitesense-dropped": "automated" });
  const addr = await repo.rateLimitHit(db, `collect:addr:${opts.ip}`, limits.perAddress.limit, limits.perAddress.windowMs);
  if (!addr.ok) return reply(429, { "retry-after": String(addr.retryAfterSec) }, "Too many requests");
  const parsed = parseCollectPayload(body);
  if (!parsed.ok) return reply(400, {}, parsed.error);
  const p = parsed.payload;
  const site = await repo.conversionSiteByKey(db, p.siteKey);
  if (!site || !site.enabled) return reply(404, {}, "Unknown or disabled site key");
  if (!origin || !site.allowedOrigins.includes(origin)) return reply(403, {}, "This origin may not send events for this site");
  const cors = corsHeaders(origin);
  const per = await repo.rateLimitHit(db, `collect:site:${site.id}`, limits.perSite.limit, limits.perSite.windowMs);
  if (!per.ok) return reply(429, { ...cors, "retry-after": String(per.retryAfterSec) }, "Too many events for this site");
  // The site's identity mode decides whether a visitor id may be kept, whatever the script sent.
  const visitorId = site.identity === "none" ? null : p.visitorId;
  if (p.type === "exposure") {
    if (!visitorId) return reply(400, cors, "Experiments need a visitor id: set identity to session or local");
    const exp = await repo.runningExperimentByKey(db, site.id, p.experiment);
    if (!exp) return reply(404, cors, "No running experiment with that key");
    const expected = assignVariant(exp.key, visitorId, exp.variants);
    if (p.variant !== expected) return reply(400, cors, "Variant does not match the assignment");
    await repo.recordExposure(db, { workspaceId: site.workspaceId, experimentId: exp.id, visitorId, variant: expected });
    return reply(204, cors);
  }
  await repo.insertConversionEvent(db, {
    workspaceId: site.workspaceId, siteId: site.id, type: p.type, name: p.type === "event" ? p.name : null, path: p.path,
    referrerHost: p.type === "pageview" ? p.referrerHost : null, visitorId,
  });
  return reply(204, cors);
}

/** OPTIONS /api/collect: only needed when a site sends JSON content types; the script itself sends simple requests. */
export async function collectPreflight(db: Db, req: Request): Promise<Response> {
  const origin = req.headers.get("origin") ?? "";
  if (!origin || !(await repo.originAcceptedAnywhere(db, origin))) return reply(403);
  return reply(204, { ...corsHeaders(origin), "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" });
}

/** GET /api/collect/script.js. Public and cacheable; loadable from any origin. */
export function trackingScriptResponse(): Response {
  return new Response(TRACKING_SCRIPT, {
    status: 200,
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "cross-origin-resource-policy": "cross-origin",
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
    },
  });
}

// ---- Management ------------------------------------------------------------------------------------

export class ConversionError extends Error {}

export const RETENTION_RANGE = { min: 1, max: 730 } as const;

/** Turns tracking on for a website: a new site key, the website's own origin allowed. */
export async function enableTracking(db: Db, workspaceId: string, websiteId: string, actorId?: string) {
  const site = await repo.getWebsite(db, workspaceId, websiteId);
  if (!site) throw new ConversionError("Website not found");
  const existing = await repo.getConversionSite(db, workspaceId, websiteId);
  if (existing) return existing;
  const row = await repo.createConversionSite(db, workspaceId, { websiteId, allowedOrigins: [new URL(site.url).origin], createdBy: actorId });
  await repo.audit(db, { workspaceId, actorKind: actorId ? "user" : "system", actorId: actorId ?? "system", action: "conversion.enable", target: row.id, data: { websiteId } });
  return row;
}

export interface TrackingSettingsInput { enabled: boolean; identity: string; origins: string; retentionDays: string | number }

export async function updateTrackingSettings(db: Db, workspaceId: string, siteId: string, input: TrackingSettingsInput, actorId?: string) {
  const errors: string[] = [];
  const identity = input.identity === "session" || input.identity === "local" ? input.identity : input.identity === "none" ? "none" : null;
  if (!identity) errors.push("Choose how visitors are identified.");
  const lines = input.origins.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const origins = [...new Set(lines.map(normalizeOrigin))];
  if (!lines.length) errors.push("Enter at least one origin, such as https://example.com.");
  const bad = lines.find((l) => !normalizeOrigin(l));
  if (bad) errors.push(`"${bad.slice(0, 80)}" is not an origin. Use scheme and host only, such as https://example.com.`);
  if (origins.length > 20) errors.push("Enter at most 20 origins.");
  const retention = Number(input.retentionDays);
  if (!Number.isInteger(retention) || retention < RETENTION_RANGE.min || retention > RETENTION_RANGE.max) errors.push(`Keep data between ${RETENTION_RANGE.min} and ${RETENTION_RANGE.max} days.`);
  if (errors.length) return { ok: false as const, error: errors.join(" ") };
  const allowedOrigins = origins.filter((o): o is string => !!o);
  const ok = await repo.updateConversionSite(db, workspaceId, siteId, { enabled: input.enabled, identity: identity!, allowedOrigins, retentionDays: retention });
  if (!ok) return { ok: false as const, error: "Tracking settings not found." };
  await repo.audit(db, { workspaceId, actorKind: actorId ? "user" : "system", actorId: actorId ?? "system", action: "conversion.configure", target: siteId, data: { enabled: input.enabled, identity, allowedOrigins, retentionDays: retention } });
  return { ok: true as const };
}

async function siteIn(db: Db, workspaceId: string, siteId: string) {
  const s = (await repo.listConversionSites(db, workspaceId)).find((x) => x.id === siteId);
  if (!s) throw new ConversionError("Tracking settings not found in this workspace");
  return s;
}

export async function addGoal(db: Db, workspaceId: string, siteId: string, input: { name: string; kind: string; match: string }) {
  await siteIn(db, workspaceId, siteId);
  const name = input.name.trim().slice(0, 80);
  if (!name) return { ok: false as const, error: "Give the goal a name." };
  const v = validateStep(input.kind, input.match);
  if (!v.ok) return v;
  if ((await repo.listGoals(db, workspaceId, siteId)).length >= 50) return { ok: false as const, error: "A website can have at most 50 goals." };
  return { ok: true as const, goal: await repo.createGoal(db, workspaceId, { siteId, name, ...v.step }) };
}

export async function addFunnel(db: Db, workspaceId: string, siteId: string, input: { name: string; steps: Array<{ kind: string; match: string }> }) {
  await siteIn(db, workspaceId, siteId);
  const name = input.name.trim().slice(0, 80);
  if (!name) return { ok: false as const, error: "Give the funnel a name." };
  const filled = input.steps.filter((s) => s.match.trim());
  if (filled.length < 2 || filled.length > 6) return { ok: false as const, error: "A funnel has 2 to 6 steps." };
  const steps: StepMatch[] = [];
  for (const [i, s] of filled.entries()) {
    const v = validateStep(s.kind, s.match);
    if (!v.ok) return { ok: false as const, error: `Step ${i + 1}: ${v.error}` };
    steps.push(v.step);
  }
  return { ok: true as const, funnel: await repo.createFunnel(db, workspaceId, { siteId, name, steps }) };
}

export async function addExperiment(db: Db, workspaceId: string, siteId: string, input: { key: string; name: string; variantA: string; variantB: string; goalId: string }, actorId?: string) {
  await siteIn(db, workspaceId, siteId);
  const key = input.key.trim();
  const name = input.name.trim().slice(0, 80) || key;
  const variants = [input.variantA.trim() || "control", input.variantB.trim()];
  if (!EXPERIMENT_KEY_RE.test(key)) return { ok: false as const, error: "The key is 1 to 48 lowercase letters, digits and dashes, starting with a letter or digit." };
  if (!variants.every((v) => VARIANT_RE.test(v))) return { ok: false as const, error: "Variant names are 1 to 32 letters, digits, _ and -." };
  if (variants[0] === variants[1]) return { ok: false as const, error: "The two variants need different names." };
  const goal = (await repo.listGoals(db, workspaceId, siteId)).find((g) => g.id === input.goalId);
  if (!goal) return { ok: false as const, error: "Choose a goal of this website. Add one first if there is none." };
  if ((await repo.listExperiments(db, workspaceId, siteId)).some((e) => e.key === key)) return { ok: false as const, error: "This website already has an experiment with that key." };
  const exp = await repo.createExperiment(db, workspaceId, { siteId, key, name, variants, goalId: goal.id, createdBy: actorId });
  await repo.audit(db, { workspaceId, actorKind: actorId ? "user" : "system", actorId: actorId ?? "system", action: "experiment.create", target: exp.id, data: { key, variants } });
  return { ok: true as const, experiment: exp };
}

/** Starts an experiment. Needs an identity mode that keeps a visitor id, and room in the workspace's "experiments" budget (running at once). */
export async function startExperiment(db: Db, workspaceId: string, experimentId: string, actorId?: string) {
  const exp = await repo.getExperiment(db, workspaceId, experimentId);
  if (!exp) throw new ConversionError("Experiment not found");
  if (exp.status !== "draft") throw new ConversionError("Only a draft experiment can be started.");
  const site = await siteIn(db, workspaceId, exp.siteId);
  if (site.identity === "none") throw new ConversionError("Experiments need to recognise a visitor across pages. Set visitor identification to session or local first.");
  const budget = (await repo.budgetsFor(db, workspaceId)).find((b) => b.kind === "experiments");
  const running = await repo.countRunningExperiments(db, workspaceId);
  if (!budget || running >= budget.limit) throw new ConversionError(`The workspace's experiments budget allows ${budget?.limit ?? 0} running at once, and ${running} are running. Stop one, or raise the budget on Policies & budgets.`);
  if (!(await repo.setExperimentStatus(db, workspaceId, experimentId, "draft", "running"))) throw new ConversionError("Only a draft experiment can be started.");
  await repo.audit(db, { workspaceId, actorKind: actorId ? "user" : "system", actorId: actorId ?? "system", action: "experiment.start", target: experimentId });
}

export async function stopExperiment(db: Db, workspaceId: string, experimentId: string, actorId?: string) {
  if (!(await repo.setExperimentStatus(db, workspaceId, experimentId, "running", "stopped"))) throw new ConversionError("Only a running experiment can be stopped.");
  await repo.audit(db, { workspaceId, actorKind: actorId ? "user" : "system", actorId: actorId ?? "system", action: "experiment.stop", target: experimentId });
}

/** Counts and the statistical test for one experiment (variant B against variant A). */
export async function experimentReport(db: Db, workspaceId: string, experimentId: string) {
  const exp = await repo.getExperiment(db, workspaceId, experimentId);
  if (!exp) return null;
  const goal = (await repo.listGoals(db, workspaceId, exp.siteId)).find((g) => g.id === exp.goalId)!;
  const counts = await repo.experimentCounts(db, workspaceId, exp, goal);
  return { experiment: exp, goal, counts, test: twoProportionTest(counts[0]!, counts[1]!) };
}

/** Funnel results over a period, from stored events with a visitor id. */
export async function funnelReport(db: Db, workspaceId: string, funnel: repo.ConversionFunnel, period: repo.Period) {
  const { events, truncated } = await repo.funnelEvents(db, workspaceId, funnel.siteId, period);
  return { ...computeFunnel(events, funnel.steps), truncated };
}
