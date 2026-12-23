/**
 * Chat notification providers: Discord (incoming webhook) and Telegram (bot). Both post SiteSense
 * notifications to one channel or chat the user chose. Connections live in the generic integrations
 * store; the webhook URL (which contains Discord's token) and the bot token are AES-256-GCM encrypted.
 * Delivery runs on the Execution Fabric (packages/autopilot/src/chat.ts).
 *
 * Documented behaviour this follows (checked 2026-12-23):
 * - Discord: Execute Webhook `POST /webhooks/{id}/{token}`, `content` up to 2000 characters, 204 without
 *   `wait`; Get Webhook with Token `GET /webhooks/{id}/{token}` needs no other auth and posts nothing.
 *   A 429 carries `retry_after` (seconds, float) and a Retry-After header. 401/403/429 count towards
 *   Discord's invalid-request limit, so a refused webhook is not retried.
 * - Telegram: `https://api.telegram.org/bot<token>/METHOD`; replies `{ ok, result }` or
 *   `{ ok: false, error_code, description, parameters?: { retry_after } }`; sendMessage text 1-4096
 *   characters; getMe and getChat read without posting.
 */
import * as repo from "@sitesense/database";
import type { ConnectionSummary, HealthResult, IntegrationProvider, ProviderContext } from "../contract";
import { WEBHOOK_EVENT_CHOICES } from "./webhook-events";

export const DISCORD_PROVIDER = "discord";
export const TELEGRAM_PROVIDER = "telegram";
export const DISCORD_MAX_CHARS = 2000;
export const TELEGRAM_MAX_CHARS = 4096;
const TIMEOUT_MS = 15_000;

interface Endpoints { discord: string; telegram: string }
let override: { endpoints?: Partial<Endpoints> } | null = null;
/** Tests point the providers at a local mock. */
export function configureChatForTests(o: { endpoints?: Partial<Endpoints> } | null) { override = o; }
export function chatEndpoints(): Endpoints {
  return {
    discord: override?.endpoints?.discord ?? process.env.SITESENSE_DISCORD_API_BASE ?? "https://discord.com/api",
    telegram: override?.endpoints?.telegram ?? process.env.SITESENSE_TELEGRAM_API_BASE ?? "https://api.telegram.org",
  };
}

const DISCORD_URL_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d{5,25})\/([A-Za-z0-9_-]{20,200})\/?$/;
const TELEGRAM_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const TELEGRAM_CHAT_RE = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

/** Splits a Discord webhook URL into id and token; null when it is not one. */
export function parseDiscordWebhook(url: string) {
  const m = DISCORD_URL_RE.exec(url.trim());
  return m ? { id: m[1]!, token: m[2]! } : null;
}

export type ChatSendResult =
  | { ok: true; status: number }
  | { ok: false; status: number | null; permanent: boolean; retryAfterMs: number | null; message: string };

async function call(url: string, init: RequestInit) {
  return fetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
}
const netFail = (e: unknown): ChatSendResult => ({ ok: false, status: null, permanent: false, retryAfterMs: null, message: (e as Error).name === "TimeoutError" ? "The request timed out." : `Network error: ${(e as Error).message}` });
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---- Discord --------------------------------------------------------------------

function discordUrl(id: string, token: string) { return `${chatEndpoints().discord}/webhooks/${id}/${token}`; }

async function discordError(res: Response): Promise<ChatSendResult> {
  const body = await res.json().catch(() => null) as { message?: string; retry_after?: number } | null;
  const header = Number(res.headers.get("retry-after"));
  const retryAfterMs = res.status === 429 ? Math.ceil(1000 * (typeof body?.retry_after === "number" ? body.retry_after : Number.isFinite(header) ? header : 1)) : null;
  // 400/401/403/404 repeat on retry and count towards Discord's invalid-request limit.
  const permanent = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408;
  return { ok: false, status: res.status, permanent, retryAfterMs, message: `Discord answered ${res.status}${body?.message ? `: ${body.message}` : ""}` };
}

/** Posts one message. Mentions are switched off, so notification text can never ping anyone. */
export async function discordSend(webhookUrl: string, text: string, signal?: AbortSignal): Promise<ChatSendResult> {
  const w = parseDiscordWebhook(webhookUrl);
  if (!w) return { ok: false, status: null, permanent: true, retryAfterMs: null, message: "The stored Discord webhook URL is not valid." };
  try {
    const res = await call(discordUrl(w.id, w.token), {
      method: "POST", headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ content: clip(text, DISCORD_MAX_CHARS), username: "SiteSense", allowed_mentions: { parse: [] } }),
    });
    if (res.ok) return { ok: true, status: res.status };
    return discordError(res);
  } catch (e) { return netFail(e); }
}

/** Reads the webhook (Get Webhook with Token): proves it exists without posting. */
export async function discordWebhookInfo(webhookUrl: string) {
  const w = parseDiscordWebhook(webhookUrl);
  if (!w) return { ok: false as const, status: null, message: "The stored Discord webhook URL is not valid." };
  try {
    const res = await call(discordUrl(w.id, w.token), { method: "GET" });
    if (!res.ok) { const e = await discordError(res); return { ok: false as const, status: res.status, message: e.ok ? "" : e.message }; }
    const b = await res.json() as { name?: string; channel_id?: string };
    return { ok: true as const, name: b.name ?? "webhook", channelId: b.channel_id ?? null };
  } catch (e) { return { ok: false as const, status: null, message: (netFail(e) as { message: string }).message }; }
}

// ---- Telegram -------------------------------------------------------------------

async function telegram(token: string, method: string, body: Record<string, unknown>, signal?: AbortSignal) {
  const res = await call(`${chatEndpoints().telegram}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const json = await res.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string; error_code?: number; parameters?: { retry_after?: number } } | null;
  return { res, json };
}

export async function telegramSend(token: string, chatId: string, text: string, signal?: AbortSignal): Promise<ChatSendResult> {
  try {
    const { res, json } = await telegram(token, "sendMessage", { chat_id: chatId, text: clip(text, TELEGRAM_MAX_CHARS), link_preview_options: { is_disabled: true } }, signal);
    if (res.ok && json?.ok) return { ok: true, status: res.status };
    const code = json?.error_code ?? res.status;
    const retry = json?.parameters?.retry_after;
    const permanent = code >= 400 && code < 500 && code !== 429;
    return { ok: false, status: code, permanent, retryAfterMs: code === 429 ? 1000 * (typeof retry === "number" ? retry : 1) : null, message: `Telegram answered ${code}${json?.description ? `: ${json.description}` : ""}` };
  } catch (e) { return netFail(e); }
}

/** getMe then getChat: proves the token and that the bot can see the chat, without posting. */
export async function telegramCheck(token: string, chatId: string) {
  try {
    const me = await telegram(token, "getMe", {});
    if (!me.json?.ok) return { ok: false as const, status: me.json?.error_code ?? me.res.status, step: "token", message: me.json?.description ?? `HTTP ${me.res.status}` };
    const chat = await telegram(token, "getChat", { chat_id: chatId });
    if (!chat.json?.ok) return { ok: false as const, status: chat.json?.error_code ?? chat.res.status, step: "chat", message: chat.json?.description ?? `HTTP ${chat.res.status}` };
    const bot = me.json.result as { username?: string };
    const c = chat.json.result as { title?: string; username?: string; type?: string };
    return { ok: true as const, bot: bot.username ?? "bot", chat: c.title ?? c.username ?? chatId, type: c.type ?? "chat" };
  } catch (e) { return { ok: false as const, status: null, step: "network", message: (netFail(e) as { message: string }).message }; }
}

// ---- Providers ------------------------------------------------------------------

const asList = (v: unknown) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String);
function events(input: Record<string, unknown>, errors: Record<string, string>) {
  const allowed = new Set<string>(WEBHOOK_EVENT_CHOICES.map((c) => c.value));
  const e = asList(input.events).filter((x) => allowed.has(x));
  if (!e.length) errors.events = "Choose at least one event.";
  return e;
}
type Row = Awaited<ReturnType<typeof repo.listIntegrations>>[number];
const stateOf = (r: Row) => (r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error") as ConnectionSummary["state"];
async function findRow(ctx: ProviderContext, provider: string, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, provider)).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}
function deliveryHealth(r: Row): HealthResult | null {
  if (r.status === "disabled") return { ok: false, state: r.consecutiveFailures ? "failing" : "unknown", detail: r.consecutiveFailures ? `Turned off after ${r.consecutiveFailures} failed deliveries in a row.` : "Turned off; nothing is posted." };
  return null;
}

export interface DiscordConfig { label: string; webhookUrl: string; events: string[] }

export const discordProvider: IntegrationProvider<DiscordConfig> = {
  kind: "available",
  id: DISCORD_PROVIDER,
  name: "Discord",
  category: "community",
  description: "Posts SiteSense notifications to a Discord channel through an incoming webhook you create in the channel's settings. Mentions are switched off. Built and tested against a local copy of Discord's documented API; not yet verified against Discord.",
  auth: "api-key",
  capabilities: ["notifications.deliver"],
  managePath: "/app/settings/chat",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "webhookUrl", label: "Webhook URL", type: "secret", required: true, help: "Channel settings, Integrations, Webhooks, Copy Webhook URL." },
    { key: "events", label: "Events", type: "multiselect", required: true, options: WEBHOOK_EVENT_CHOICES },
  ],
  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const webhookUrl = String(input.webhookUrl ?? "").trim();
    if (!parseDiscordWebhook(webhookUrl)) errors.webhookUrl = "Paste the full webhook URL, which starts with https://discord.com/api/webhooks/.";
    const ev = events(input, errors);
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, config: { label: String(input.label ?? "").trim().slice(0, 120) || "Discord channel", webhookUrl, events: ev } };
  },
  async connect(ctx, c) {
    const w = parseDiscordWebhook(c.webhookUrl)!;
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: DISCORD_PROVIDER, label: c.label, config: { events: c.events, webhookId: w.id }, secret: c.webhookUrl,
      capabilities: { "notifications.deliver": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: discordSummary(row) };
  },
  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, DISCORD_PROVIDER)).filter((r) => r.status !== "revoked").map(discordSummary);
  },
  async health(ctx, id) {
    const r = await findRow(ctx, DISCORD_PROVIDER, id);
    if (!r) return null;
    const off = deliveryHealth(r);
    if (off) return off;
    const url = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!url) return { ok: false, state: "failing", detail: "The stored webhook URL is missing. Remove this connection and add it again." };
    const info = await discordWebhookInfo(url);
    if (info.ok) {
      if (r.status === "error") await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "connected", null);
      return { ok: true, state: "healthy", detail: `Discord knows the webhook "${info.name}"${info.channelId ? ` for channel ${info.channelId}` : ""}. Nothing was posted.` };
    }
    if (info.status === 401 || info.status === 403 || info.status === 404) return { ok: false, state: "failing", detail: `Discord does not accept this webhook any more (it may have been deleted): ${info.message}` };
    return { ok: false, state: "degraded", detail: `The check did not finish: ${info.message}` };
  },
  async setEnabled(ctx, id, enabled) {
    if (!(await findRow(ctx, DISCORD_PROVIDER, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },
  /** Erases the webhook URL. Delete the webhook in Discord to revoke it there. */
  async revoke(ctx, id) { return repo.revokeIntegration(ctx.db, ctx.workspaceId, id); },
};

function discordSummary(r: Row): ConnectionSummary {
  const ev = Array.isArray(r.config.events) ? (r.config.events as string[]) : [];
  const facts = [`webhook ${String(r.config.webhookId ?? "")}`, `events: ${ev.join(", ")}`];
  if (r.consecutiveFailures > 0) facts.push(`${r.consecutiveFailures} failed in a row`);
  return { id: r.id, providerId: DISCORD_PROVIDER, label: r.label, state: stateOf(r), facts, createdAt: r.createdAt };
}

export interface TelegramConfig { label: string; botToken: string; chatId: string; events: string[] }

export const telegramProvider: IntegrationProvider<TelegramConfig> = {
  kind: "available",
  id: TELEGRAM_PROVIDER,
  name: "Telegram",
  category: "community",
  description: "Posts SiteSense notifications to a Telegram chat or channel through a bot you create with @BotFather and add to the chat. Built and tested against a local copy of the documented Bot API; not yet verified against Telegram.",
  auth: "api-key",
  capabilities: ["notifications.deliver"],
  managePath: "/app/settings/chat",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "botToken", label: "Bot token", type: "secret", required: true },
    { key: "chatId", label: "Chat ID or @channel", type: "text", required: true },
    { key: "events", label: "Events", type: "multiselect", required: true, options: WEBHOOK_EVENT_CHOICES },
  ],
  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const botToken = String(input.botToken ?? "").trim();
    if (!TELEGRAM_TOKEN_RE.test(botToken)) errors.botToken = "Paste the token @BotFather gave you, in the form 123456789:ABC…";
    const chatId = String(input.chatId ?? "").trim();
    if (!TELEGRAM_CHAT_RE.test(chatId)) errors.chatId = "Enter a numeric chat ID (groups start with -) or a public channel such as @mychannel.";
    const ev = events(input, errors);
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, config: { label: String(input.label ?? "").trim().slice(0, 120) || `Telegram ${chatId}`, botToken, chatId, events: ev } };
  },
  async connect(ctx, c) {
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: TELEGRAM_PROVIDER, label: c.label, config: { events: c.events, chatId: c.chatId, botId: c.botToken.split(":")[0] }, secret: c.botToken,
      capabilities: { "notifications.deliver": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: telegramSummary(row) };
  },
  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, TELEGRAM_PROVIDER)).filter((r) => r.status !== "revoked").map(telegramSummary);
  },
  async health(ctx, id) {
    const r = await findRow(ctx, TELEGRAM_PROVIDER, id);
    if (!r) return null;
    const off = deliveryHealth(r);
    if (off) return off;
    const token = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!token) return { ok: false, state: "failing", detail: "The stored bot token is missing. Remove this connection and add it again." };
    const chk = await telegramCheck(token, String(r.config.chatId));
    if (chk.ok) {
      if (r.status === "error") await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "connected", null);
      return { ok: true, state: "healthy", detail: `Bot @${chk.bot} can see ${chk.type} "${chk.chat}". Nothing was posted.` };
    }
    if (chk.step === "token") return { ok: false, state: "failing", detail: `Telegram did not accept the bot token: ${chk.message}` };
    if (chk.step === "chat") return { ok: false, state: "failing", detail: `The bot cannot see chat ${String(r.config.chatId)}; add the bot to it: ${chk.message}` };
    return { ok: false, state: "degraded", detail: `The check did not finish: ${chk.message}` };
  },
  async setEnabled(ctx, id, enabled) {
    if (!(await findRow(ctx, TELEGRAM_PROVIDER, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },
  /** Erases the bot token. Revoke it with @BotFather to stop the bot itself. */
  async revoke(ctx, id) { return repo.revokeIntegration(ctx.db, ctx.workspaceId, id); },
};

function telegramSummary(r: Row): ConnectionSummary {
  const ev = Array.isArray(r.config.events) ? (r.config.events as string[]) : [];
  const facts = [`chat ${String(r.config.chatId ?? "")}`, `bot ${String(r.config.botId ?? "")}`, `events: ${ev.join(", ")}`];
  if (r.consecutiveFailures > 0) facts.push(`${r.consecutiveFailures} failed in a row`);
  return { id: r.id, providerId: TELEGRAM_PROVIDER, label: r.label, state: stateOf(r), facts, createdAt: r.createdAt };
}
