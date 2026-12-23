/**
 * ConversionPilot: first-party event analysis. Pure functions only (no database): variant
 * assignment, goal and funnel matching, the two-proportion test for experiments, payload validation
 * and the tracking script served to websites. Storage and ingestion live in ./ingest.ts.
 */
export { TRACKING_SCRIPT } from "./script";

// ---- Deterministic assignment ----------------------------------------------------------------------

/** FNV-1a, 32 bit. The tracking script uses the same function, so browser and server agree. */
export function fnv1a(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * MurmurHash3's 32-bit finalizer. FNV-1a alone is not enough for `hash % 2`: its lowest bit is the
 * parity of the input bytes, so every two-variant experiment would split visitors the same way.
 */
export function mix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** The variant a visitor gets in an experiment: always the same for the same key, visitor and variant list. */
export function assignVariant(experimentKey: string, visitorId: string, variants: readonly string[]): string {
  if (!variants.length) throw new Error("An experiment needs variants");
  return variants[mix32(fnv1a(`${experimentKey}:${visitorId}`)) % variants.length]!;
}

// ---- Goals and funnels -----------------------------------------------------------------------------

export interface StepMatch { kind: "path" | "event"; match: string }
export interface TrackedEvent { type: "pageview" | "event"; name: string | null; path: string; visitorId: string | null; at: Date }

/** A path goal matches a pageview path exactly, or by prefix when it ends in "*". An event goal matches the event name exactly. */
export function matchesStep(step: StepMatch, e: Pick<TrackedEvent, "type" | "name" | "path">): boolean {
  if (step.kind === "event") return e.type === "event" && e.name === step.match;
  if (e.type !== "pageview") return false;
  return step.match.endsWith("*") ? e.path.startsWith(step.match.slice(0, -1)) : e.path === step.match;
}

export interface FunnelStepResult { step: StepMatch; visitors: number; fromPrevious: number | null; fromFirst: number | null }

/**
 * Visitors who completed each step in order (a step counts only after the previous step, at the
 * same time or later). Events without a visitor id cannot be linked and are ignored.
 */
export function computeFunnel(events: readonly TrackedEvent[], steps: readonly StepMatch[]): { steps: FunnelStepResult[]; visitorsConsidered: number } {
  const byVisitor = new Map<string, TrackedEvent[]>();
  for (const e of events) {
    if (!e.visitorId) continue;
    const list = byVisitor.get(e.visitorId);
    if (list) list.push(e); else byVisitor.set(e.visitorId, [e]);
  }
  const reached = steps.map(() => 0);
  for (const list of byVisitor.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime());
    let i = 0;
    let cursor = 0;
    for (; i < steps.length; i++) {
      let found = -1;
      for (let j = cursor; j < list.length; j++) if (matchesStep(steps[i]!, list[j]!)) { found = j; break; }
      if (found < 0) break;
      reached[i]!++;
      cursor = found;
    }
  }
  return {
    visitorsConsidered: byVisitor.size,
    steps: steps.map((step, i) => ({
      step,
      visitors: reached[i]!,
      fromPrevious: i === 0 ? null : reached[i - 1]! > 0 ? reached[i]! / reached[i - 1]! : null,
      fromFirst: i === 0 ? null : reached[0]! > 0 ? reached[i]! / reached[0]! : null,
    })),
  };
}

// ---- Two-proportion test -----------------------------------------------------------------------------

/** Complementary error function (Numerical Recipes erfcc; fractional error below 1.2e-7 everywhere). */
export function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

/** Standard normal cumulative distribution. */
export const normalCdf = (z: number) => 0.5 * erfc(-z / Math.SQRT2);

/** Exposures needed in each variant before SiteSense computes a result at all. */
export const MIN_EXPOSURES_PER_VARIANT = 100;
/** Conversions and non-conversions needed in each variant for the normal approximation to hold. */
export const MIN_OUTCOMES_PER_VARIANT = 10;
export const SIGNIFICANCE_LEVEL = 0.05;

export interface VariantCounts { variant: string; exposures: number; conversions: number }

export type TestResult =
  | { state: "not-enough-data"; reasons: string[]; rates: Array<number | null> }
  | {
    state: "no-significant-difference" | "significant";
    rates: [number, number];
    /** Rate of B minus rate of A, as a proportion. */
    difference: number;
    /** 95 % confidence interval of the difference (unpooled Wald). */
    interval: [number, number];
    z: number;
    /** Two-sided p-value of the pooled two-proportion z-test. */
    pValue: number;
    alpha: number;
  };

/**
 * Pooled two-proportion z-test of variant B against variant A, two-sided, at the 5 % level. It
 * reports "not enough data" until each variant has MIN_EXPOSURES_PER_VARIANT exposures and at least
 * MIN_OUTCOMES_PER_VARIANT conversions and non-conversions, because the normal approximation does
 * not hold below that. A non-significant result is never reported as "no effect".
 */
export function twoProportionTest(a: VariantCounts, b: VariantCounts, alpha = SIGNIFICANCE_LEVEL): TestResult {
  const rate = (v: VariantCounts) => (v.exposures > 0 ? v.conversions / v.exposures : null);
  const reasons: string[] = [];
  for (const v of [a, b]) {
    if (v.conversions > v.exposures || v.conversions < 0) throw new Error(`Variant ${v.variant}: conversions exceed exposures`);
    if (v.exposures < MIN_EXPOSURES_PER_VARIANT) reasons.push(`${v.variant} has ${v.exposures} of the ${MIN_EXPOSURES_PER_VARIANT} visitors needed`);
    else if (v.conversions < MIN_OUTCOMES_PER_VARIANT) reasons.push(`${v.variant} has ${v.conversions} of the ${MIN_OUTCOMES_PER_VARIANT} conversions needed`);
    else if (v.exposures - v.conversions < MIN_OUTCOMES_PER_VARIANT) reasons.push(`${v.variant} has ${v.exposures - v.conversions} of the ${MIN_OUTCOMES_PER_VARIANT} visitors without a conversion needed`);
  }
  if (reasons.length) return { state: "not-enough-data", reasons, rates: [rate(a), rate(b)] };
  const p1 = a.conversions / a.exposures;
  const p2 = b.conversions / b.exposures;
  const pooled = (a.conversions + b.conversions) / (a.exposures + b.exposures);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.exposures + 1 / b.exposures));
  const z = (p2 - p1) / se;
  const pValue = Math.min(1, erfc(Math.abs(z) / Math.SQRT2));
  const seDiff = Math.sqrt((p1 * (1 - p1)) / a.exposures + (p2 * (1 - p2)) / b.exposures);
  const zCrit = 1.959963984540054;
  return {
    state: pValue < alpha ? "significant" : "no-significant-difference",
    rates: [p1, p2], difference: p2 - p1, interval: [p2 - p1 - zCrit * seDiff, p2 - p1 + zCrit * seDiff], z, pValue, alpha,
  };
}

// ---- Collection payload ------------------------------------------------------------------------------

export const MAX_PAYLOAD_BYTES = 2048;
const NAME_RE = /^[A-Za-z0-9 _.:/-]{1,64}$/;
const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const HOST_RE = /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/;
export const EXPERIMENT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const VARIANT_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const EVENT_NAME_RE = NAME_RE;

export type CollectPayload =
  | { siteKey: string; type: "pageview"; path: string; referrerHost: string | null; visitorId: string | null }
  | { siteKey: string; type: "event"; name: string; path: string; visitorId: string | null }
  | { siteKey: string; type: "exposure"; experiment: string; variant: string; path: string; visitorId: string | null };

/** Parses what the tracking script sends. Returns an error message for anything unexpected. */
export function parseCollectPayload(raw: string): { ok: true; payload: CollectPayload } | { ok: false; error: string } {
  let b: Record<string, unknown>;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "Body must be a JSON object" };
    b = v as Record<string, unknown>;
  } catch {
    return { ok: false, error: "Body is not JSON" };
  }
  const siteKey = typeof b.k === "string" ? b.k : "";
  if (!KEY_RE.test(siteKey)) return { ok: false, error: "Missing or malformed site key" };
  const path = typeof b.u === "string" ? b.u : "";
  if (!path.startsWith("/") || path.length > 512 || /[\s?#]/.test(path)) return { ok: false, error: "u must be a URL path without query or fragment" };
  let visitorId: string | null = null;
  if (b.v !== undefined) {
    if (typeof b.v !== "string" || !VISITOR_RE.test(b.v)) return { ok: false, error: "Malformed visitor id" };
    visitorId = b.v;
  }
  if (b.t === "pageview") {
    let referrerHost: string | null = null;
    if (b.r !== undefined) {
      if (typeof b.r !== "string" || !HOST_RE.test(b.r)) return { ok: false, error: "r must be a host name" };
      referrerHost = b.r.toLowerCase();
    }
    return { ok: true, payload: { siteKey, type: "pageview", path, referrerHost, visitorId } };
  }
  if (b.t === "event") {
    if (typeof b.n !== "string" || !NAME_RE.test(b.n)) return { ok: false, error: "Event names are 1 to 64 letters, digits, spaces and _ . : / -" };
    return { ok: true, payload: { siteKey, type: "event", name: b.n, path, visitorId } };
  }
  if (b.t === "exposure") {
    if (typeof b.x !== "string" || !EXPERIMENT_KEY_RE.test(b.x)) return { ok: false, error: "Malformed experiment key" };
    if (typeof b.n !== "string" || !VARIANT_RE.test(b.n)) return { ok: false, error: "Malformed variant" };
    return { ok: true, payload: { siteKey, type: "exposure", experiment: b.x, variant: b.n, path, visitorId } };
  }
  return { ok: false, error: "t must be pageview, event or exposure" };
}

const BOT_RE = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|monitor|curl|wget|python|java\/|go-http|okhttp|axios|node-fetch|undici|phantom|selenium|puppeteer|playwright|facebookexternalhit|embedly|scrapy|httpclient|libwww|^$/i;

/** Requests from automated clients (by User-Agent, or none at all). Not stored. */
export const isBotUserAgent = (ua: string | null | undefined) => BOT_RE.test((ua ?? "").trim());

/** Do Not Track or Global Privacy Control in the request headers. Such requests are not stored. */
export const optedOut = (headers: Headers) => headers.get("dnt") === "1" || headers.get("sec-gpc") === "1";

/** Normalises an origin the user typed ("https://Example.com/" → "https://example.com"); null when it is not one. */
export function normalizeOrigin(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Checks a goal or funnel step the user typed. */
export function validateStep(kind: string, match: string): { ok: true; step: StepMatch } | { ok: false; error: string } {
  const m = match.trim();
  if (kind === "path") {
    if (!m.startsWith("/") || m.length > 512 || /[\s?#]/.test(m) || m.indexOf("*") !== -1 && m.indexOf("*") !== m.length - 1) return { ok: false, error: "A page goal is a path such as /thanks, or a prefix such as /docs/* (the * only at the end)." };
    return { ok: true, step: { kind: "path", match: m } };
  }
  if (kind === "event") {
    if (!NAME_RE.test(m)) return { ok: false, error: "An event name is 1 to 64 letters, digits, spaces and _ . : / -" };
    return { ok: true, step: { kind: "event", match: m } };
  }
  return { ok: false, error: "Choose a page or an event." };
}

export const describeStep = (s: StepMatch) => (s.kind === "path" ? `Page ${s.match}` : `Event “${s.match}”`);
