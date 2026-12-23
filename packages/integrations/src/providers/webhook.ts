/**
 * Generic signed webhooks as an integration provider. Connections live in the `webhooks` table;
 * delivery runs on the Execution Fabric (packages/autopilot/src/webhooks.ts).
 */
import { assertPublicUrl } from "@sitesense/core";
import * as repo from "@sitesense/database";
import type { ConnectionSummary, IntegrationProvider, ProviderContext } from "../contract";
import { WEBHOOK_EVENT_CHOICES } from "./webhook-events";

export interface WebhookConfig {
  url: string;
  description: string;
  events: string[];
  allowPrivateNetwork: boolean;
}

type WebhookRow = Awaited<ReturnType<typeof repo.listWebhooks>>[number];

function summary(w: WebhookRow): ConnectionSummary {
  const facts = [`events: ${w.events.join(", ")}`];
  if (w.allowPrivateNetwork) facts.push("private network allowed");
  return { id: w.id, providerId: "webhook", label: w.description ? `${w.description} (${w.url})` : w.url, state: w.enabled ? "active" : "disabled", facts, createdAt: w.createdAt };
}

async function find(ctx: ProviderContext, id: string) {
  return (await repo.listWebhooks(ctx.db, ctx.workspaceId)).find((w) => w.id === id) ?? null;
}

const asBool = (v: unknown) => v === true || v === "on" || v === "true" || v === "1";

export const webhookProvider: IntegrationProvider<WebhookConfig> = {
  kind: "available",
  id: "webhook",
  name: "Webhooks",
  category: "notifications",
  description: "Signed JSON POSTs to your own endpoint for each subscribed notification, retried with backoff.",
  auth: "signing-secret",
  capabilities: ["notifications.deliver"],
  managePath: "/app/settings/webhooks",
  configFields: [
    { key: "url", label: "Endpoint URL", type: "url", required: true },
    { key: "description", label: "Description", type: "text" },
    { key: "events", label: "Events", type: "multiselect", required: true, options: WEBHOOK_EVENT_CHOICES },
    { key: "allowPrivateNetwork", label: "Allow private network", type: "boolean", help: "Only for an endpoint on your own network." },
  ],

  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const raw = String(input.url ?? "").trim();
    const allowPrivateNetwork = asBool(input.allowPrivateNetwork);
    let url: URL | null = null;
    try { url = new URL(raw); } catch { errors.url = "Enter a full URL, for example https://hooks.example.com/sitesense."; }
    if (url && url.protocol !== "https:" && url.protocol !== "http:") errors.url = "Use an http or https URL.";
    if (raw.length > 2000) errors.url = "That URL is too long.";
    if (url && !errors.url && !allowPrivateNetwork) {
      try {
        await assertPublicUrl(url.toString());
      } catch (e) {
        const msg = (e as Error).message;
        errors.url = /non-public address/.test(msg) ? `${msg}. Tick "Allow private network" only for an endpoint on your own network.` : `${msg}.`;
      }
    }
    const allowed = new Set<string>(WEBHOOK_EVENT_CHOICES.map((c) => c.value));
    const given = Array.isArray(input.events) ? input.events : input.events === undefined ? [] : [input.events];
    const events = given.map(String).filter((e) => allowed.has(e));
    if (!events.length) errors.events = "Choose at least one event.";
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, config: { url: url!.toString(), description: String(input.description ?? "").trim().slice(0, 120), events, allowPrivateNetwork } };
  },

  async connect(ctx, config) {
    const { webhook, secret } = await repo.createWebhook(ctx.db, ctx.workspaceId, { ...config, createdBy: ctx.actorId }, ctx.secretKey);
    return { connection: summary(webhook as WebhookRow), secret };
  },

  async list(ctx) {
    return (await repo.listWebhooks(ctx.db, ctx.workspaceId)).map(summary);
  },

  async health(ctx, id) {
    const w = await find(ctx, id);
    if (!w) return null;
    const last = w.lastDeliveryAt ? `${w.lastDeliveryAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : null;
    if (!w.enabled && w.consecutiveFailures >= repo.WEBHOOK_DISABLE_AFTER) {
      return { ok: false, state: "failing", detail: `Switched off after ${w.consecutiveFailures} failed deliveries in a row.` };
    }
    if (!w.enabled) return { ok: false, state: "unknown", detail: "Turned off; nothing is being delivered." };
    if (w.consecutiveFailures > 0) {
      return { ok: false, state: "degraded", detail: `${w.consecutiveFailures} failed ${w.consecutiveFailures === 1 ? "delivery" : "deliveries"} in a row; last success ${last ?? "never"}.` };
    }
    if (last) return { ok: true, state: "healthy", detail: `Last delivery succeeded at ${last}.` };
    return { ok: false, state: "unknown", detail: "No deliveries yet. Send a test to check the endpoint." };
  },

  async setEnabled(ctx, id, enabled) {
    if (!(await find(ctx, id))) return false;
    await repo.setWebhookEnabled(ctx.db, ctx.workspaceId, id, enabled);
    return true;
  },

  async revoke(ctx, id) {
    return repo.deleteWebhook(ctx.db, ctx.workspaceId, id);
  },
};
