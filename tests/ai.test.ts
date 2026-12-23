/**
 * The AI provider abstraction and the Anthropic adapter: connection, encrypted key, budgets
 * (reserve, refuse, settle), call log, retries with backoff, timeouts, refusals, health, revoke and
 * workspace isolation. Runs against tests/fixtures/anthropic-mock.ts. Nothing here talks to Anthropic.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { sha256 } from "@sitesense/core";
import {
  anthropicMessages, backoffMs, checkHealth, configureAnthropicForTests, connectProvider, costMicroUsd, getProvider, revokeConnection, setConnectionEnabled,
  anthropicSettings, type ProviderContext,
} from "@sitesense/integrations";
import { formatUsd, generate, NOT_CONNECTED_MESSAGE, provenanceLabel } from "@sitesense/ai";
import { freshDb, seedWorkspace } from "./helpers";
import { startAnthropicMock, type AnthropicMock } from "./fixtures/anthropic-mock";

const SECRET = "ai-test-secret-key-0123456789abcdef0123456789";
const API_KEY = "sk-ant-test-0000000000000000000000";
let h: repo.DbHandle;
let m: AnthropicMock;
let sleeps: number[] = [];

beforeAll(async () => {
  h = await freshDb();
  m = await startAnthropicMock({ key: API_KEY });
});
afterAll(async () => {
  configureAnthropicForTests(null);
  await m.close();
  await h.close();
});
beforeEach(() => {
  sleeps = [];
  configureAnthropicForTests({ endpoints: { base: m.origin }, sleep: async (ms) => { sleeps.push(ms); } });
});
afterEach(() => { m.script.length = 0; m.log.length = 0; });

type Seeded = Awaited<ReturnType<typeof seedWorkspace>>;
const ctxFor = (s: Seeded): ProviderContext => ({ db: h.db, workspaceId: s.workspace.id, actorId: s.user.id, secretKey: SECRET });
const ai = (s: Seeded) => ({ db: h.db, workspaceId: s.workspace.id, secretKey: SECRET, actorId: s.user.id });
const budget = async (s: Seeded, kind: string) => (await repo.budgetsFor(h.db, s.workspace.id)).find((b) => b.kind === kind)!;
const calls = (s: Seeded) => h.db.select().from(repo.schema.aiCalls).where(eq(repo.schema.aiCalls.workspaceId, s.workspace.id));

async function connected(opts: Record<string, unknown> = {}, limits = { tokens: 100_000, cents: 1000 }) {
  const s = await seedWorkspace(h);
  const r = await connectProvider(ctxFor(s), "anthropic", { apiKey: API_KEY, model: "claude-opus-5-6", ...opts });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  await repo.setBudgetLimit(h.db, s.workspace.id, "ai_tokens", limits.tokens);
  await repo.setBudgetLimit(h.db, s.workspace.id, "ai_cost_cents", limits.cents);
  return { s, id: r.connection.id };
}

describe("Anthropic provider", () => {
  it("is a connectable provider that validates input and stores the key encrypted", async () => {
    const p = getProvider("anthropic");
    expect(p?.kind).toBe("available");
    const s = await seedWorkspace(h);
    const bad = await connectProvider(ctxFor(s), "anthropic", { apiKey: "short", model: "gpt 4", maxOutputTokens: "99999", timeoutSeconds: "1" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors).sort()).toEqual(["apiKey", "maxOutputTokens", "model", "timeoutSeconds"]);
    const unpriced = await connectProvider(ctxFor(s), "anthropic", { apiKey: API_KEY, model: "claude-future-9" });
    expect(unpriced.ok).toBe(false);
    if (!unpriced.ok) expect(unpriced.errors.pricing).toMatch(/no list price/);
    const half = await connectProvider(ctxFor(s), "anthropic", { apiKey: API_KEY, model: "claude-future-9", inputPrice: "3" });
    expect(half.ok).toBe(false);

    const ok = await connectProvider(ctxFor(s), "anthropic", { apiKey: API_KEY, model: "claude-future-9", inputPrice: "3", outputPrice: "15" });
    expect(ok.ok).toBe(true);
    const [row] = await h.db.select().from(repo.schema.integrations).where(eq(repo.schema.integrations.workspaceId, s.workspace.id));
    expect(row!.credentialEnvelope).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(API_KEY);
    expect(anthropicSettings(row!.config).pricing).toEqual({ input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 });
    expect(await repo.integrationSecret(h.db, s.workspace.id, row!.id, SECRET)).toBe(API_KEY);
    const audit = await h.db.select().from(repo.schema.auditEvents).where(and(eq(repo.schema.auditEvents.workspaceId, s.workspace.id), eq(repo.schema.auditEvents.action, "integration.connect")));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(API_KEY);
  });

  it("costs calls from the documented prices, including Haiku's long-prompt tier", () => {
    const opus = anthropicSettings({ model: "claude-opus-5-6" });
    // $4 / $20 per million: 1,000 input + 500 output = 0.004 + 0.010 dollars.
    expect(costMicroUsd(opus, { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(14_000);
    expect(costMicroUsd(opus, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 })).toBe(5_200_000);
    const haiku = anthropicSettings({ model: "claude-haiku-5-5" });
    expect(costMicroUsd(haiku, { inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(10_500);
    expect(costMicroUsd(haiku, { inputTokens: 100_001, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(Math.ceil(100_001 * 0.5 + 1000 * 2.5));
    expect(formatUsd(14_000)).toBe("$0.01");
    expect(formatUsd(500)).toBe("$0.0005");
    expect(formatUsd(4)).toBe("under $0.0001");
    for (let i = 0; i < 8; i++) {
      const b = backoffMs(i, () => 1);
      expect(b).toBe(Math.min(8000, 500 * 2 ** i));
      expect(backoffMs(i, () => 0)).toBe(Math.round(b * 0.75));
    }
  });
});

describe("generate()", () => {
  it("says the provider is not connected and logs it, without any request", async () => {
    const s = await seedWorkspace(h);
    const r = await generate(ai(s), { purpose: "test.call", prompt: "Hello" });
    expect(r).toMatchObject({ ok: false, reason: "not-connected", message: NOT_CONNECTED_MESSAGE });
    expect(m.log).toHaveLength(0);
    const [row] = await calls(s);
    expect(row).toMatchObject({ outcome: "not-connected", provider: "none", purpose: "test.call", promptHash: sha256(JSON.stringify({ system: "", prompt: "Hello" })) });
  });

  it("refuses before sending while the AI budgets are 0 (the default)", async () => {
    const { s } = await connected({}, { tokens: 0, cents: 0 });
    const r = await generate(ai(s), { purpose: "test.call", prompt: "Hello" });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.reason).toBe("budget"); expect(r.message).toMatch(/ai_tokens/); }
    await repo.setBudgetLimit(h.db, s.workspace.id, "ai_tokens", 100_000);
    const r2 = await generate(ai(s), { purpose: "test.call", prompt: "Hello" });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.message).toMatch(/ai_cost_cents/);
    expect(m.log).toHaveLength(0);
    expect((await budget(s, "ai_tokens")).used).toBe(0); // the token reservation was released
    expect((await calls(s)).map((c) => c.outcome)).toEqual(["budget", "budget"]);
  });

  it("sends a documented Messages request, logs it, and settles the budgets to real usage", async () => {
    const { s, id } = await connected({ maxOutputTokens: "1000" });
    m.script.push({ kind: "ok", text: "A short meta description.", usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    const r = await generate(ai(s), { purpose: "contentforge.meta", system: "You write meta descriptions.", prompt: "Page: pricing", maxTokens: 5000, effort: "low" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.text).toBe("A short meta description.");
    expect(r.costMicroUsd).toBe(1200 * 4 + 300 * 20);
    expect(provenanceLabel(r.provenance)).toMatch(/^Generated by claude-opus-5-6 \(Anthropic\) on \d{4}-\d{2}-\d{2}$/);

    const req = m.log.find((l) => l.path === "/v1/messages")!;
    expect(req.headers["x-api-key"]).toBe(API_KEY);
    expect(req.headers["anthropic-version"]).toBe("2026-10-21");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body).toEqual({ model: "claude-opus-5-6", max_tokens: 1000, system: "You write meta descriptions.", messages: [{ role: "user", content: "Page: pricing" }], output_config: { effort: "low" } });

    const [row] = await calls(s);
    expect(row).toMatchObject({
      outcome: "ok", provider: "anthropic", model: "claude-opus-5-6", connectionId: id, purpose: "contentforge.meta", stopReason: "end_turn",
      inputTokens: 1200, outputTokens: 300, costMicroUsd: 10_800, attempts: 1, createdBy: s.user.id,
      promptHash: sha256(JSON.stringify({ system: "You write meta descriptions.", prompt: "Page: pricing" })),
    });
    expect(row!.requestId).toMatch(/^req_/);
    expect(row!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(row)).not.toContain("Page: pricing"); // prompts are not stored
    expect((await budget(s, "ai_tokens")).used).toBe(1500);
    expect((await budget(s, "ai_cost_cents")).used).toBe(2); // $0.0108 rounds up to 2 cents
    const conn = (await repo.listIntegrations(h.db, s.workspace.id, "anthropic"))[0]!;
    expect(conn.lastSuccessAt).toBeTruthy();
  });

  it("charges the cost budget by the running total, not one cent per small call", async () => {
    const { s } = await connected({ model: "claude-haiku-5-5", maxOutputTokens: "100" });
    for (let i = 0; i < 5; i++) {
      m.script.push({ kind: "ok", text: "ok", usage: { input_tokens: 10_000, output_tokens: 100 } }); // 1,050 micro-dollars each
      expect((await generate(ai(s), { purpose: "test.call", prompt: `n${i}` })).ok).toBe(true);
    }
    // 5 × $0.00105 = $0.00525: one cent, not five.
    expect((await budget(s, "ai_cost_cents")).used).toBe(1);
    expect((await budget(s, "ai_tokens")).used).toBe(5 * 10_100);
  });

  it("retries 429 after retry-after and 529 with backoff, then succeeds", async () => {
    const { s } = await connected();
    m.script.push({ kind: "error", status: 429, type: "rate_limit_error", headers: { "retry-after": "2" } }, { kind: "error", status: 529, type: "overloaded_error" }, { kind: "ok", text: "done" });
    const r = await generate(ai(s), { purpose: "test.call", prompt: "x" });
    expect(r.ok).toBe(true);
    expect(sleeps[0]).toBe(2000);
    expect(sleeps[1]).toBeGreaterThanOrEqual(750);
    expect(sleeps[1]).toBeLessThanOrEqual(1000);
    expect((await calls(s))[0]).toMatchObject({ outcome: "ok", attempts: 3 });
  });

  it("gives up after the retries and releases the reservation; never retries 400s, spend caps or x-should-retry: false", async () => {
    const { s } = await connected();
    m.script.push(...Array.from({ length: 3 }, () => ({ kind: "error" as const, status: 500, type: "api_error" })));
    const r = await generate(ai(s), { purpose: "test.call", prompt: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("error");
    expect(m.log.filter((l) => l.path === "/v1/messages")).toHaveLength(3);
    expect((await budget(s, "ai_tokens")).used).toBe(0);
    expect((await budget(s, "ai_cost_cents")).used).toBe(0);

    const once = async (reply: Parameters<typeof m.script.push>[0]) => {
      m.log.length = 0; m.script.length = 0; m.script.push(reply, { kind: "ok" });
      const res = await anthropicMessages(API_KEY, { model: "claude-opus-5-6", maxTokens: 10, prompt: "x", timeoutMs: 5000 });
      return { res, sent: m.log.length };
    };
    expect(await once({ kind: "error", status: 400, type: "invalid_request_error", message: "bad" })).toMatchObject({ sent: 1, res: { ok: false, kind: "invalid-request" } });
    expect(await once({ kind: "error", status: 429, type: "rate_limit_error", errorCode: "enforced_spend_limit_reached" })).toMatchObject({ sent: 1, res: { ok: false, kind: "rate-limited", errorCode: "enforced_spend_limit_reached" } });
    expect(await once({ kind: "error", status: 500, type: "api_error", headers: { "x-should-retry": "false" } })).toMatchObject({ sent: 1 });
    expect(await once({ kind: "error", status: 429, type: "rate_limit_error", headers: { "retry-after": "600" } })).toMatchObject({ sent: 1 });
    expect(await once({ kind: "error", status: 400, type: "invalid_request_error", headers: { "x-should-retry": "true" } })).toMatchObject({ sent: 2, res: { ok: true } });
  });

  it("times out a hung request, retries it, and reports it as possibly billed", async () => {
    m.script.push({ kind: "hang" }, { kind: "hang" }, { kind: "hang" });
    const t0 = Date.now();
    const r = await anthropicMessages(API_KEY, { model: "claude-opus-5-6", maxTokens: 10, prompt: "x", timeoutMs: 150 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r).toMatchObject({ ok: false, kind: "timeout", attempts: 3, mayHaveBeenBilled: true });
  });

  it("keeps the reservation when a response may have been billed but cannot be read", async () => {
    const { s } = await connected({ maxOutputTokens: "100" });
    m.script.push({ kind: "garbage" });
    const r = await generate(ai(s), { purpose: "test.call", prompt: "x" });
    expect(r.ok).toBe(false);
    expect((await budget(s, "ai_tokens")).used).toBeGreaterThan(100);
    expect((await calls(s))[0]!.errorMessage).toMatch(/reservation kept/);
  });

  it("reports a refusal without output, and still records its usage", async () => {
    const { s } = await connected();
    m.script.push({ kind: "ok", text: "", stopReason: "refusal", usage: { input_tokens: 50, output_tokens: 0 } });
    const r = await generate(ai(s), { purpose: "test.call", prompt: "x" });
    expect(r).toMatchObject({ ok: false, reason: "refused" });
    expect((await calls(s))[0]).toMatchObject({ outcome: "refused", stopReason: "refusal", inputTokens: 50, costMicroUsd: 200 });
  });

  it("marks the connection as failing on a rejected key, so later calls say not connected; health shows why", async () => {
    const { s, id } = await connected();
    m.keys.delete(API_KEY);
    try {
      const r = await generate(ai(s), { purpose: "test.call", prompt: "x" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toMatch(/refused the credentials/);
      expect(m.log.filter((l) => l.path === "/v1/messages")).toHaveLength(1); // 401 is not retried
      expect((await repo.listIntegrations(h.db, s.workspace.id, "anthropic"))[0]!.status).toBe("error");
      expect((await generate(ai(s), { purpose: "test.call", prompt: "x" })).ok).toBe(false);
      expect((await calls(s)).map((c) => c.outcome).sort()).toEqual(["error", "not-connected"]);
      const hlt = await checkHealth(ctxFor(s), "anthropic", id);
      expect(hlt).toMatchObject({ ok: false, state: "failing" });
      expect(hlt.detail).toMatch(/did not accept the key/);
      expect(JSON.stringify(await calls(s))).not.toContain(API_KEY);
    } finally {
      m.keys.add(API_KEY);
    }
    const ok = await checkHealth(ctxFor(s), "anthropic", id);
    expect(ok).toMatchObject({ ok: true, state: "healthy" });
    expect(ok.detail).toMatch(/Claude Opus 5\.6/);
    expect((await repo.listIntegrations(h.db, s.workspace.id, "anthropic"))[0]!.status).toBe("connected");
    expect(m.log.every((l) => l.path !== "/v1/messages" || l.method === "POST")).toBe(true);
  });

  it("health reports a model the key cannot use", async () => {
    const { s, id } = await connected({ model: "claude-future-9", inputPrice: "1", outputPrice: "2" });
    const hlt = await checkHealth(ctxFor(s), "anthropic", id);
    expect(hlt.state).toBe("failing");
    expect(hlt.detail).toMatch(/not available to it/);
  });

  it("stops using a connection that is turned off or removed, and keeps workspaces apart", async () => {
    const { s, id } = await connected();
    const other = await seedWorkspace(h);
    await repo.setBudgetLimit(h.db, other.workspace.id, "ai_tokens", 100_000);
    await repo.setBudgetLimit(h.db, other.workspace.id, "ai_cost_cents", 1000);
    expect((await generate(ai(other), { purpose: "test.call", prompt: "x" })).ok).toBe(false);
    expect(await getProvider("anthropic")!.kind).toBe("available");
    await setConnectionEnabled(ctxFor(s), "anthropic", id, false);
    expect(await generate(ai(s), { purpose: "test.call", prompt: "x" })).toMatchObject({ ok: false, reason: "not-connected" });
    await setConnectionEnabled(ctxFor(s), "anthropic", id, true);
    expect((await generate(ai(s), { purpose: "test.call", prompt: "x" })).ok).toBe(true);
    await revokeConnection(ctxFor(s), "anthropic", id);
    expect(await repo.integrationSecret(h.db, s.workspace.id, id, SECRET)).toBeNull();
    expect(await generate(ai(s), { purpose: "test.call", prompt: "x" })).toMatchObject({ ok: false, reason: "not-connected" });
    expect(m.log.filter((l) => l.path === "/v1/messages")).toHaveLength(1);
  });

  it("refuses empty prompts and bad purposes without sending", async () => {
    const { s } = await connected();
    expect(await generate(ai(s), { purpose: "test.call", prompt: "  " })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await generate(ai(s), { purpose: "Bad Purpose!", prompt: "x" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(m.log).toHaveLength(0);
  });
});
