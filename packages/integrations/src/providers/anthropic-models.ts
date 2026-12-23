/** Anthropic model defaults and prices. No imports, so client components can use it. */
export const ANTHROPIC_PRICES_CHECKED = "2026-12-23";
export const ANTHROPIC_PRICES_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";

/** US dollars per million tokens. */
export interface ModelPricing { input: number; output: number; cacheWrite: number; cacheRead: number }

export interface AnthropicModel {
  id: string;
  name: string;
  pricing: ModelPricing;
  /** Claude Haiku 5.5 charges more when a prompt is over 100,000 tokens. */
  longPrompt?: { over: number; pricing: ModelPricing };
  note?: string;
}

/** Defaults offered in the UI. Prices per the pricing page on ANTHROPIC_PRICES_CHECKED; a connection can override them. */
export const ANTHROPIC_MODELS: readonly AnthropicModel[] = [
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", pricing: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 }, note: "Most capable Opus. Needs 30-day data retention on the Anthropic organization." },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", pricing: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", pricing: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }, longPrompt: { over: 100_000, pricing: { input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 } } },
];
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-6";
export const MODEL_ID_RE = /^[a-z0-9][a-z0-9.-]{2,79}$/;
export const MAX_OUTPUT_TOKENS_LIMIT = 16_000;
