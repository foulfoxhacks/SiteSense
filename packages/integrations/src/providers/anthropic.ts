/**
 * Anthropic (Claude) through the Messages API, with plain fetch and no SDK.
 *
 * Request and response shapes, headers, error types, retry rules and prices were taken from the
 * official documentation on 2026-12-23:
 *   https://platform.claude.com/docs/en/api/errors          (error shape, x-should-retry, retry-after)
 *   https://platform.claude.com/docs/en/api/versioning      (anthropic-version header)
 *   https://platform.claude.com/docs/en/api/migration-2026-10-21  (no temperature/top_p/top_k)
 *   https://platform.claude.com/docs/en/about-claude/pricing
 * This adapter has only been run against a local mock of those documented shapes
 * (tests/fixtures/anthropic-mock.ts), never against Anthropic.
 *
 * A connection is one API key (encrypted in the generic `integrations` store, never shown again),
 * a model, and the prices used to cost each call. Calls go through @sitesense/ai, which applies
 * budgets and logs every call.
 */
import * as repo from "@sitesense/database";
import type { ConnectionSummary, HealthResult, IntegrationProvider, ProviderContext } from "../contract";

export const ANTHROPIC_PROVIDER = "anthropic";
export const ANTHROPIC_VERSION = "2026-10-21";
import { ANTHROPIC_MODELS, ANTHROPIC_PRICES_CHECKED, DEFAULT_ANTHROPIC_MODEL, MAX_OUTPUT_TOKENS_LIMIT, MODEL_ID_RE, type AnthropicModel, type ModelPricing } from "./anthropic-models";
export * from "./anthropic-models";

export interface AnthropicSettings {
  model: string;
  pricing: ModelPricing;
  longPrompt: AnthropicModel["longPrompt"] | null;
  /** True when the prices were entered for this connection instead of taken from the defaults. */
  customPricing: boolean;
  maxOutputTokens: number;
  timeoutMs: number;
}

export function anthropicSettings(config: Record<string, unknown>): AnthropicSettings {
  const model = typeof config.model === "string" && MODEL_ID_RE.test(config.model) ? config.model : DEFAULT_ANTHROPIC_MODEL;
  const known = ANTHROPIC_MODELS.find((m) => m.id === model);
  const p = config.pricing as Partial<ModelPricing> | undefined;
  const custom = !!p && typeof p.input === "number" && typeof p.output === "number";
  const pricing: ModelPricing = custom
    ? { input: p!.input!, output: p!.output!, cacheWrite: typeof p!.cacheWrite === "number" ? p!.cacheWrite : p!.input! * 1.25, cacheRead: typeof p!.cacheRead === "number" ? p!.cacheRead : p!.input! * 0.1 }
    : known?.pricing ?? { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  return {
    model, pricing, customPricing: custom, longPrompt: custom ? null : known?.longPrompt ?? null,
    maxOutputTokens: clampInt(config.maxOutputTokens, 1, MAX_OUTPUT_TOKENS_LIMIT, 4096),
    timeoutMs: clampInt(config.timeoutSeconds, 10, 600, 120) * 1000,
  };
}

function clampInt(v: unknown, min: number, max: number, dflt: number) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
}

export interface Usage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

/** Cost of a call in millionths of a dollar, rounded up. */
export function costMicroUsd(s: Pick<AnthropicSettings, "pricing" | "longPrompt">, u: Usage): number {
  const promptTokens = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  const p = s.longPrompt && promptTokens > s.longPrompt.over ? s.longPrompt.pricing : s.pricing;
  // $/MTok equals micro-dollars per token.
  return Math.ceil(u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite);
}

// ---- HTTP --------------------------------------------------------------------------------------

export interface AnthropicEndpoints {
  /** API origin without a trailing slash. */
  base: string;
}

let testOverride: { endpoints: AnthropicEndpoints; sleep?: (ms: number) => Promise<void> } | null = null;

/** Tests only: use a local mock server and (optionally) a fake sleep. Pass null to go back. */
export function configureAnthropicForTests(o: typeof testOverride) {
  testOverride = o;
}

/**
 * The API origin. SITESENSE_ANTHROPIC_BASE_URL lets an operator send calls through their own
 * gateway (or a local mock in development); it is server configuration, not something a workspace
 * can set, because the key is sent to it.
 */
export function anthropicEndpoints(env: Record<string, string | undefined> = process.env): AnthropicEndpoints {
  if (testOverride) return testOverride.endpoints;
  const base = env.SITESENSE_ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "");
  return { base: base || "https://api.anthropic.com" };
}

const sleep = (ms: number) => (testOverride?.sleep ?? ((x: number) => new Promise<void>((r) => setTimeout(r, x))))(ms);

export type AnthropicErrorKind = "auth" | "permission" | "billing" | "invalid-request" | "not-found" | "too-large" | "rate-limited" | "overloaded" | "server" | "timeout" | "network";

export type MessagesResult =
  | { ok: true; text: string; stopReason: string; model: string; usage: Usage; requestId: string | null; attempts: number }
  | { ok: false; kind: AnthropicErrorKind; status: number; errorType: string | null; errorCode: string | null; message: string; requestId: string | null; attempts: number; mayHaveBeenBilled: boolean };

export interface MessagesRequest {
  model: string;
  maxTokens: number;
  system?: string;
  prompt: string;
  effort?: "low" | "medium" | "high";
  timeoutMs: number;
}

export const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 60_000;

/** Exponential backoff from 0.5 to 8 seconds, with jitter, as the documentation describes for the SDKs. */
export function backoffMs(retry: number, random = Math.random) {
  const base = Math.min(8000, 500 * 2 ** retry);
  return Math.round(base * (0.75 + 0.25 * random()));
}

function kindFor(status: number, type: string | null): AnthropicErrorKind {
  if (type === "timeout_error" || status === 504) return "timeout";
  if (status === 401) return "auth";
  if (status === 402) return "billing";
  if (status === 403) return "permission";
  if (status === 404) return "not-found";
  if (status === 413) return "too-large";
  if (status === 429) return "rate-limited";
  if (status === 529 || type === "overloaded_error") return "overloaded";
  if (status >= 500) return "server";
  return "invalid-request";
}

function retryAfterMs(h: Headers): number | null {
  const ms = Number(h.get("retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const raw = h.get("retry-after");
  if (!raw) return null;
  const s = Number(raw);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const d = Date.parse(raw);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
}

/** Sends one Messages request, retrying connection errors, timeouts, 408/409/429/5xx as the documentation says. */
export async function anthropicMessages(apiKey: string, req: MessagesRequest): Promise<MessagesResult> {
  const { base } = anthropicEndpoints();
  const body: Record<string, unknown> = {
    model: req.model, max_tokens: req.maxTokens,
    messages: [{ role: "user", content: req.prompt }],
  };
  if (req.system) body.system = req.system;
  if (req.effort) body.output_config = { effort: req.effort };
  const json = JSON.stringify(body);

  let last: Extract<MessagesResult, { ok: false }> | null = null;
  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${base}/v1/messages`, {
        method: "POST", body: json, redirect: "error", signal: AbortSignal.timeout(req.timeoutMs),
        headers: { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json", accept: "application/json" },
      });
    } catch (e) {
      const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
      // The request may have reached Anthropic before the connection failed, so it may be billed.
      last = { ok: false, kind: timedOut ? "timeout" : "network", status: 0, errorType: null, errorCode: null, message: timedOut ? `No answer within ${Math.round(req.timeoutMs / 1000)} s.` : `Could not reach the Anthropic API: ${(e as Error).message}`, requestId: null, attempts: attempt, mayHaveBeenBilled: true };
      if (attempt <= MAX_RETRIES) { await sleep(backoffMs(attempt - 1)); continue; }
      return last;
    }
    const requestId = res.headers.get("request-id");
    const text = await res.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }

    if (res.ok) {
      if (!data || !Array.isArray(data.content) || !data.usage) {
        return { ok: false, kind: "server", status: res.status, errorType: null, errorCode: null, message: "The API answered with a body SiteSense does not understand.", requestId, attempts: attempt, mayHaveBeenBilled: true };
      }
      const out = data.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("");
      const u = data.usage;
      const n = (v: unknown) => (typeof v === "number" && v >= 0 ? Math.trunc(v) : 0);
      return {
        ok: true, text: out, stopReason: String(data.stop_reason ?? ""), model: String(data.model ?? req.model), requestId, attempts: attempt,
        usage: { inputTokens: n(u.input_tokens), outputTokens: n(u.output_tokens), cacheReadTokens: n(u.cache_read_input_tokens), cacheWriteTokens: n(u.cache_creation_input_tokens) },
      };
    }

    const errorType = typeof data?.error?.type === "string" ? data.error.type : null;
    const errorCode = typeof data?.error?.details?.error_code === "string" ? data.error.details.error_code : null;
    const apiMessage = typeof data?.error?.message === "string" ? data.error.message.slice(0, 300) : `HTTP ${res.status}`;
    const kind = kindFor(res.status, errorType);
    last = { ok: false, kind, status: res.status, errorType, errorCode, message: apiMessage, requestId: requestId ?? (typeof data?.request_id === "string" ? data.request_id : null), attempts: attempt, mayHaveBeenBilled: false };

    const should = res.headers.get("x-should-retry");
    let retry = should === "true" ? true : should === "false" ? false : [408, 409, 429].includes(res.status) || res.status >= 500;
    // A spend cap keeps failing until the organization's access resumes: retrying only adds load.
    if (errorCode === "enforced_spend_limit_reached") retry = false;
    if (!retry || attempt > MAX_RETRIES) return last;
    const after = retryAfterMs(res.headers);
    if (after !== null && after > MAX_RETRY_AFTER_MS) return last;
    await sleep(after ?? backoffMs(attempt - 1));
  }
  return last!;
}

/** Looks up one model with the key: free, and proves both the key and access to the model. */
export async function anthropicModelInfo(apiKey: string, model: string, timeoutMs = 15_000): Promise<{ ok: true; displayName: string } | { ok: false; status: number; message: string }> {
  const { base } = anthropicEndpoints();
  try {
    const res = await fetch(`${base}/v1/models/${encodeURIComponent(model)}`, {
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION, accept: "application/json" },
    });
    const data: any = await res.json().catch(() => null);
    if (res.ok) return { ok: true, displayName: typeof data?.display_name === "string" ? data.display_name : model };
    return { ok: false, status: res.status, message: typeof data?.error?.message === "string" ? data.error.message.slice(0, 300) : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, message: `Could not reach the Anthropic API: ${(e as Error).message}` };
  }
}

// ---- Provider ----------------------------------------------------------------------------------

export interface AnthropicConfig {
  label: string;
  apiKey: string;
  model: string;
  pricing: ModelPricing | null;
  maxOutputTokens: number;
  timeoutSeconds: number;
}

const usd = (n: number) => `$${n}`;

function summary(r: Awaited<ReturnType<typeof repo.listIntegrations>>[number]): ConnectionSummary {
  const c = anthropicSettings(r.config);
  const facts = [
    `model ${c.model}`,
    `${usd(c.pricing.input)} / ${usd(c.pricing.output)} per million input / output tokens${c.customPricing ? " (entered for this connection)" : ` (Anthropic's list price on ${ANTHROPIC_PRICES_CHECKED})`}`,
    `up to ${c.maxOutputTokens.toLocaleString("en-US")} output tokens a call, ${c.timeoutMs / 1000} s timeout`,
  ];
  if (r.consecutiveFailures > 0) facts.push(`${r.consecutiveFailures} failed in a row`);
  const state = r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error";
  return { id: r.id, providerId: ANTHROPIC_PROVIDER, label: r.label, state, facts, createdAt: r.createdAt };
}

async function find(ctx: ProviderContext, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, ANTHROPIC_PROVIDER)).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}

/** Prices derived from the input price (documented multipliers 1.25x and 0.1x), without float noise. */
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const priceOk = (n: number) => Number.isFinite(n) && n >= 0 && n <= 10_000;

export const anthropicProvider: IntegrationProvider<AnthropicConfig> = {
  kind: "available",
  id: ANTHROPIC_PROVIDER,
  name: "Anthropic (Claude)",
  category: "ai",
  description: "Claude through the Anthropic Messages API, for drafts that a person reviews. Every call is checked against the AI budgets and logged with its tokens, cost and outcome. Built and tested against a local copy of the documented API; not yet verified against Anthropic.",
  auth: "api-key",
  capabilities: ["ai.generate"],
  managePath: "/app/settings/ai",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "apiKey", label: "API key", type: "secret", required: true },
    { key: "model", label: "Model", type: "text", required: true },
    { key: "inputPrice", label: "Input price (US$ per million tokens)", type: "number" },
    { key: "outputPrice", label: "Output price (US$ per million tokens)", type: "number" },
    { key: "maxOutputTokens", label: "Most output tokens per call", type: "number" },
    { key: "timeoutSeconds", label: "Timeout (seconds)", type: "number" },
  ],

  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const apiKey = String(input.apiKey ?? "").trim();
    if (!apiKey) errors.apiKey = "Enter the API key.";
    else if (apiKey.length < 20 || apiKey.length > 300 || /\s/.test(apiKey)) errors.apiKey = "That does not look like an API key (no spaces, 20 to 300 characters).";
    const model = String(input.model ?? "").trim();
    if (!MODEL_ID_RE.test(model)) errors.model = "Enter a model ID such as claude-opus-5-6.";
    const known = ANTHROPIC_MODELS.some((m) => m.id === model);
    const inRaw = String(input.inputPrice ?? "").trim();
    const outRaw = String(input.outputPrice ?? "").trim();
    let pricing: ModelPricing | null = null;
    if (inRaw || outRaw) {
      const i = Number(inRaw), o = Number(outRaw);
      if (!inRaw || !outRaw || !priceOk(i) || !priceOk(o)) errors.pricing = "Enter both prices as numbers of US dollars per million tokens, or leave both empty.";
      else pricing = { input: i, output: o, cacheWrite: round6(i * 1.25), cacheRead: round6(i * 0.1) };
    } else if (model && !known && !errors.model) {
      errors.pricing = `SiteSense has no list price for ${model}. Enter its input and output prices so every call can be costed against the budget.`;
    }
    const maxRaw = String(input.maxOutputTokens ?? "").trim();
    const maxOutputTokens = maxRaw ? Number(maxRaw) : 4096;
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS_LIMIT) errors.maxOutputTokens = `Enter a whole number from 1 to ${MAX_OUTPUT_TOKENS_LIMIT.toLocaleString("en-US")}.`;
    const toRaw = String(input.timeoutSeconds ?? "").trim();
    const timeoutSeconds = toRaw ? Number(toRaw) : 120;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 600) errors.timeoutSeconds = "Enter a timeout from 10 to 600 seconds.";
    if (Object.keys(errors).length) return { ok: false, errors };
    const label = String(input.label ?? "").trim().slice(0, 120) || `Claude (${model})`;
    return { ok: true, config: { label, apiKey, model, pricing, maxOutputTokens, timeoutSeconds } };
  },

  async connect(ctx, c) {
    const { label, apiKey, pricing, ...settings } = c;
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: ANTHROPIC_PROVIDER, label, config: { ...settings, ...(pricing ? { pricing } : {}) }, secret: apiKey,
      capabilities: { "ai.generate": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: summary(row) };
  },

  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, ANTHROPIC_PROVIDER)).filter((r) => r.status !== "revoked").map(summary);
  },

  /** Asks the Models API about the configured model: free, and it proves the key works. */
  async health(ctx, id): Promise<HealthResult | null> {
    const r = await find(ctx, id);
    if (!r) return null;
    if (r.status === "disabled") return { ok: false, state: "unknown", detail: "Turned off; no AI calls are made with it." };
    const key = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!key) return { ok: false, state: "failing", detail: "The stored API key is missing. Remove this connection and add it again." };
    const c = anthropicSettings(r.config);
    const info = await anthropicModelInfo(key, c.model);
    if (info.ok) {
      if (r.status === "error") await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "connected", null);
      return { ok: true, state: "healthy", detail: `Anthropic accepted the key and offers ${info.displayName} (${c.model}) to it.` };
    }
    if (info.status === 401) return { ok: false, state: "failing", detail: `Anthropic did not accept the key: ${info.message}` };
    if (info.status === 403 || info.status === 404) return { ok: false, state: "failing", detail: `The key works but ${c.model} is not available to it: ${info.message}` };
    return { ok: false, state: "degraded", detail: `The check did not finish: ${info.message}` };
  },

  async setEnabled(ctx, id, enabled) {
    if (!(await find(ctx, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },

  /** Erases the key. Anthropic keys are revoked in the Claude Console; SiteSense cannot do that. */
  async revoke(ctx, id) {
    return repo.revokeIntegration(ctx.db, ctx.workspaceId, id);
  },
};
