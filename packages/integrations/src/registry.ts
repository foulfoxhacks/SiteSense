import type { IntegrationProvider, PlannedProvider, ProviderEntry } from "./contract";
import { webhookProvider } from "./providers/webhook";
import { smtpProvider } from "./providers/smtp";
import { searchConsoleProvider } from "./providers/search-console";
import { anthropicProvider } from "./providers/anthropic";
import { githubProvider } from "./providers/github";
import { discordProvider, telegramProvider } from "./providers/chat";
import { mastodonProvider } from "./providers/mastodon";
import { wordpressProvider } from "./providers/wordpress";

const planned = (id: string, name: string, category: PlannedProvider["category"], requirement: string): PlannedProvider => ({ kind: "planned", id, name, category, requirement });

const NEEDS_DEV_ACCESS = "Official developer access for this platform. Publishing always needs human approval.";

/**
 * Every provider SiteSense knows about. Only "available" entries can be connected; the rest are
 * listed honestly with what they need. Add a provider here and nowhere else.
 */
const BUILT_IN: readonly ProviderEntry[] = [
  webhookProvider,
  smtpProvider,
  searchConsoleProvider,
  anthropicProvider,
  githubProvider,
  discordProvider,
  telegramProvider,
  mastodonProvider,
  wordpressProvider,
  planned("bing-webmaster", "Bing Webmaster Tools", "search-data", "A Bing Webmaster API key."),
  planned("google-analytics", "Google Analytics 4", "analytics", "A Google Cloud OAuth client with Analytics access."),
  planned("gitdrop", "GitDrop", "developer", "API access to the GitDrop instance."),
  ...([["bluesky", "Bluesky"], ["youtube", "YouTube"], ["x", "X"], ["linkedin", "LinkedIn"], ["reddit", "Reddit"], ["instagram", "Instagram"], ["facebook-pages", "Facebook Pages"], ["threads", "Threads"], ["tiktok", "TikTok"], ["twitch", "Twitch"], ["kick", "Kick"]] as const)
    .map(([id, name]) => planned(id, name, "social", NEEDS_DEV_ACCESS)),
  planned("openai", "OpenAI", "ai", "An API key and an agreed spending limit (it costs money)."),
  planned("google-gemini", "Google Gemini", "ai", "An API key and an agreed spending limit (it costs money)."),
  planned("openrouter", "OpenRouter", "ai", "An API key and an agreed spending limit (it costs money)."),
  planned("openai-compatible", "OpenAI-compatible endpoint", "ai", "The endpoint URL and, if it needs one, a key."),
];

// Process-wide (globalThis), so registrations made through one bundled copy of this module (Next.js
// can give each route its own) are seen by all of them.
const extra: ProviderEntry[] = ((globalThis as Record<symbol, unknown>)[Symbol.for("sitesense.providers")] ??= []) as ProviderEntry[];

/** Built-in providers plus any registered at runtime (tests; later, plugins). */
export function listProviders(): readonly ProviderEntry[] {
  return [...BUILT_IN, ...extra];
}

/** The providers that ship with SiteSense. */
export const PROVIDERS = BUILT_IN;

/** Registers a provider. Returns a function that removes it again. Ids must be unique. */
export function registerProvider(p: ProviderEntry): () => void {
  if (listProviders().some((x) => x.id === p.id)) throw new Error(`Integration provider id "${p.id}" is already registered`);
  extra.push(p);
  return () => { const i = extra.indexOf(p); if (i >= 0) extra.splice(i, 1); };
}

export function getProvider(id: string): ProviderEntry | undefined {
  return listProviders().find((p) => p.id === id);
}

export function availableProviders(): IntegrationProvider<any>[] {
  return listProviders().filter((p): p is IntegrationProvider<any> => p.kind === "available");
}
