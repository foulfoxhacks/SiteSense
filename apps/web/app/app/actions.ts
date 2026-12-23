"use server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import * as repo from "@sitesense/database";
import { assertPublicUrl, normalizeUrl } from "@sitesense/core";
import { approve, cancel, propose } from "@sitesense/autopilot";
import { canModifyPolicies, type BudgetKind, type Permission } from "@sitesense/policies";
import { db } from "@/lib/db";
import { WEBHOOK_EVENT_CHOICES } from "@/lib/webhook-events";
import { requirePermission, requireSession, SESSION_COOKIE, WS_COOKIE } from "@/lib/auth";

export type FormState = { error?: string; ok?: string; secret?: string } | undefined;

const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });

async function guard(p: Permission) {
  return requirePermission(p);
}

export async function switchWorkspace(formData: FormData) {
  const s = await requireSession();
  const id = String(formData.get("workspaceId"));
  if (!s.workspaces.some((w) => w.id === id)) throw new Error("Not a member of that workspace");
  (await cookies()).set(WS_COOKIE, id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" });
  redirect("/app");
}

export async function toggleTheme(formData: FormData) {
  const jar = await cookies();
  jar.set("ss_theme", jar.get("ss_theme")?.value === "light" ? "dark" : "light", { sameSite: "lax", path: "/", maxAge: 31536000 });
  const back = String(formData.get("back") ?? "/app");
  redirect(back.startsWith("/") ? back : "/app");
}

export async function logout() {
  const jar = await cookies();
  const t = jar.get(SESSION_COOKIE)?.value;
  if (t) await repo.deleteSession(await db(), t);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}

export async function addWebsite(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await guard("project.write");
    const d = await db();
    const url = normalizeUrl(String(formData.get("url") ?? "").trim());
    if (!url) return { error: "Enter a full http:// or https:// URL." };
    if (await repo.findWebsiteByUrl(d, s.workspace.id, url)) return { error: "That website is already connected." };
    const maxPages = Number(formData.get("maxPages") || 500);
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100000) return { error: "Page budget must be between 1 and 100,000." };
    const interval = formData.get("recrawl") ? Number(formData.get("recrawl")) : null;
    const project = (await repo.listProjects(d, s.workspace.id))[0] ?? (await repo.createProject(d, s.workspace.id, "Default project"));
    const allowPrivate = formData.get("allowPrivate") === "on";
    if (allowPrivate && !s.can("integration.manage")) return { error: "Only admins can allow private-network crawling." };
    const w = await repo.createWebsite(d, s.workspace.id, { projectId: project.id, url, crawlMaxPages: maxPages, recrawlIntervalHours: interval, allowPrivateNetwork: allowPrivate });
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "website.create", target: w.id, data: { url } });
    revalidatePath("/app/websites");
    return { ok: `Connected ${url}.` };
  } catch (e) {
    return fail(e);
  }
}

export async function crawlNow(formData: FormData) {
  const s = await guard("crawl.run");
  const d = await db();
  const websiteId = String(formData.get("websiteId"));
  const site = await repo.getWebsite(d, s.workspace.id, websiteId);
  if (!site) throw new Error("Website not found");
  const a = await propose(d, { workspaceId: s.workspace.id, projectId: site.projectId, operation: "crawl.website", input: { websiteId }, trigger: "user", principal: s.principal });
  revalidatePath("/app/websites");
  redirect(`/app/automation/${a.id}`);
}

export async function approveAction(formData: FormData) {
  const s = await guard("action.approve");
  const id = String(formData.get("actionId"));
  await approve(await db(), s.workspace.id, id, s.principal);
  revalidatePath("/app/automation");
  redirect(`/app/automation/${id}`);
}

export async function cancelAction(formData: FormData) {
  const s = await guard("action.approve");
  const id = String(formData.get("actionId"));
  await cancel(await db(), s.workspace.id, id, s.principal);
  revalidatePath("/app/automation");
  redirect(`/app/automation/${id}`);
}

export async function setAutonomyAction(formData: FormData) {
  const s = await guard("policy.manage");
  if (!canModifyPolicies(s.principal)) throw new Error("Only owners and admins can change autonomy");
  const level = String(formData.get("autonomy"));
  if (!["observe", "assist", "autonomous", "research"].includes(level)) throw new Error("Invalid autonomy level");
  const d = await db();
  await repo.setAutonomy(d, s.workspace.id, level as "assist");
  await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "policy.autonomy", data: { level } });
  revalidatePath("/app/automation/policies");
}

export async function addRuleAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await guard("policy.manage");
    const actionType = String(formData.get("actionType") ?? "").trim();
    const effect = String(formData.get("effect"));
    const maxRisk = String(formData.get("maxRisk"));
    if (!/^[a-z0-9.*_-]+$/i.test(actionType)) return { error: "Action type may contain letters, digits, dots, dashes and *." };
    if (!["allow", "require_approval", "deny"].includes(effect)) return { error: "Invalid effect." };
    if (!["none", "low", "medium", "high", "critical"].includes(maxRisk)) return { error: "Invalid risk level." };
    const d = await db();
    const r = await repo.addPolicyRule(d, s.workspace.id, { actionType, effect: effect as "allow", maxRisk: maxRisk as "low", description: String(formData.get("description") ?? "") || null, createdBy: s.user.id });
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "policy.rule.create", target: r.id, data: { actionType, effect, maxRisk } });
    revalidatePath("/app/automation/policies");
    return { ok: "Rule added." };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteRuleAction(formData: FormData) {
  const s = await guard("policy.manage");
  const d = await db();
  const id = String(formData.get("ruleId"));
  await repo.deletePolicyRule(d, s.workspace.id, id);
  await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "policy.rule.delete", target: id });
  revalidatePath("/app/automation/policies");
}

export async function setBudgetAction(formData: FormData) {
  const s = await guard("policy.manage");
  const kind = String(formData.get("kind")) as BudgetKind;
  const limit = Number(formData.get("limit"));
  if (!Number.isInteger(limit) || limit < 0 || limit > 10_000_000) throw new Error("Limit must be a whole number between 0 and 10,000,000");
  const d = await db();
  await repo.setBudgetLimit(d, s.workspace.id, kind, limit);
  await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "budget.update", data: { kind, limit } });
  revalidatePath("/app/automation/policies");
}

export async function createApiKeyAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await guard("apikey.manage");
    const name = String(formData.get("name") ?? "").trim();
    if (!name || name.length > 60) return { error: "Give the key a name up to 60 characters." };
    const scopes = formData.getAll("scopes").map(String).filter((x) => s.can(x as Permission) && x !== "policy.manage" && x !== "user.manage");
    if (!scopes.length) return { error: "Choose at least one scope." };
    const d = await db();
    const { key, record } = await repo.createApiKey(d, s.workspace.id, name, scopes, s.user.id);
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "apikey.create", target: record.id, data: { scopes } });
    revalidatePath("/app/settings/api-keys");
    return { ok: "Key created. Copy it now; it won't be shown again.", secret: key };
  } catch (e) {
    return fail(e);
  }
}

export async function revokeApiKeyAction(formData: FormData) {
  const s = await guard("apikey.manage");
  const d = await db();
  const id = String(formData.get("keyId"));
  await repo.revokeApiKey(d, s.workspace.id, id);
  await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "apikey.revoke", target: id });
  revalidatePath("/app/settings/api-keys");
}

export async function markNotificationsReadAction() {
  const s = await requireSession();
  await repo.markNotificationsRead(await db(), s.workspace.id);
  revalidatePath("/app");
}

// ---- Webhooks ------------------------------------------------------------------------------

export async function createWebhookAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await guard("integration.manage");
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) return { error: "SITESENSE_SECRET_KEY is not set on the server, so webhook secrets cannot be stored. Run sitesense doctor." };
    const raw = String(formData.get("url") ?? "").trim();
    let url: URL;
    try { url = new URL(raw); } catch { return { error: "Enter a full URL, for example https://hooks.example.com/sitesense." }; }
    if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "Use an http or https URL." };
    if (raw.length > 2000) return { error: "That URL is too long." };
    const allowPrivate = formData.get("allowPrivate") === "on";
    if (!allowPrivate) {
      try { await assertPublicUrl(url.toString()); } catch (e) { return { error: `${(e as Error).message}. Tick "Allow private network" only for an endpoint on your own network.` }; }
    }
    const allowed = new Set<string>(WEBHOOK_EVENT_CHOICES.map((c) => c.value));
    const events = formData.getAll("events").map(String).filter((e) => allowed.has(e));
    if (!events.length) return { error: "Choose at least one event." };
    const d = await db();
    const { webhook, secret } = await repo.createWebhook(d, s.workspace.id, { url: url.toString(), description: String(formData.get("description") ?? "").slice(0, 120), events, allowPrivateNetwork: allowPrivate, createdBy: s.user.id }, secretKey);
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "webhook.create", target: webhook.id, data: { url: webhook.url, events, allowPrivateNetwork: allowPrivate } });
    revalidatePath("/app/settings/webhooks");
    return { ok: "Webhook added. Copy its signing secret now; it won't be shown again.", secret };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteWebhookAction(formData: FormData) {
  const s = await guard("integration.manage");
  const d = await db();
  const id = String(formData.get("webhookId"));
  if (await repo.deleteWebhook(d, s.workspace.id, id)) await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "webhook.delete", target: id });
  revalidatePath("/app/settings/webhooks");
}

export async function toggleWebhookAction(formData: FormData) {
  const s = await guard("integration.manage");
  const d = await db();
  const id = String(formData.get("webhookId"));
  const enable = formData.get("enable") === "1";
  await repo.setWebhookEnabled(d, s.workspace.id, id, enable);
  await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: enable ? "webhook.enable" : "webhook.disable", target: id });
  revalidatePath("/app/settings/webhooks");
}

export async function testWebhookAction(formData: FormData) {
  const s = await guard("integration.manage");
  const id = String(formData.get("webhookId"));
  await repo.emitEvent(await db(), s.workspace.id, "webhook.test", { message: "Test delivery from SiteSense", requestedBy: s.user.id }, id);
  revalidatePath("/app/settings/webhooks");
}
