"use server";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import * as repo from "@sitesense/database";
import { assertPublicUrl, normalizeUrl } from "@sitesense/core";
import { checkCompetitorUrl, COMPETITOR_MAX_PAGES } from "@sitesense/competitor-graph";
import { checkHealth, connectProvider, revokeConnection, selectSearchConsoleProperty, setConnectionEnabled, startSearchConsoleAuthorization } from "@sitesense/integrations";
import { approve, cancel, propose } from "@sitesense/autopilot";
import { canModifyPolicies, type BudgetKind, type Permission } from "@sitesense/policies";
import { enablePlugin, listLoadedPlugins } from "@sitesense/plugins";
import { db } from "@/lib/db";
import { privateOptInRefusal } from "@/lib/private-network";
import { requirePermission, requireSession, WS_COOKIE } from "@/lib/auth";
import { getAuth } from "@/lib/auth-server";
import { withClientAddress } from "@sitesense/auth";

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
  // Deletes the session row and clears the cookie (nextCookies() applies Better Auth's Set-Cookie here).
  await (await getAuth()).api.signOut({ headers: withClientAddress(await headers()) }).catch(() => undefined);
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
    { const refusal = privateOptInRefusal(allowPrivate); if (refusal) return { error: refusal }; }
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

// ---- Integrations (all changes go through @sitesense/integrations) -------------------------

async function integrationContext(p: Permission) {
  const s = await guard(p);
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set on the server, so integration credentials cannot be stored. Run sitesense doctor.");
  return { s, ctx: { db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey } };
}

const formInput = (fd: FormData) => ({
  url: fd.get("url") ?? "",
  description: fd.get("description") ?? "",
  events: fd.getAll("events").map(String),
  allowPrivateNetwork: fd.get("allowPrivate") === "on",
});

export async function createWebhookAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const { ctx } = await integrationContext("integration.manage");
    { const refusal = privateOptInRefusal(formInput(formData).allowPrivateNetwork); if (refusal) return { error: refusal }; }
    const r = await connectProvider(ctx, "webhook", formInput(formData));
    if (!r.ok) return { error: Object.values(r.errors).join(" ") };
    revalidatePath("/app/settings/webhooks");
    revalidatePath("/app/settings/integrations");
    return { ok: "Webhook added. Copy its signing secret now; it won't be shown again.", secret: r.secret };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteWebhookAction(formData: FormData) {
  const { ctx } = await integrationContext("integration.manage");
  await revokeConnection(ctx, "webhook", String(formData.get("webhookId")));
  revalidatePath("/app/settings/webhooks");
  revalidatePath("/app/settings/integrations");
}

export async function toggleWebhookAction(formData: FormData) {
  const { ctx } = await integrationContext("integration.manage");
  await setConnectionEnabled(ctx, "webhook", String(formData.get("webhookId")), formData.get("enable") === "1");
  revalidatePath("/app/settings/webhooks");
  revalidatePath("/app/settings/integrations");
}

export async function testWebhookAction(formData: FormData) {
  const s = await guard("integration.manage");
  const id = String(formData.get("webhookId"));
  await repo.emitEvent(await db(), s.workspace.id, "webhook.test", { message: "Test delivery from SiteSense", requestedBy: s.user.id }, id);
  revalidatePath("/app/settings/webhooks");
}

export async function checkIntegrationHealthAction(formData: FormData) {
  const { ctx } = await integrationContext("integration.manage");
  await checkHealth(ctx, String(formData.get("provider")), String(formData.get("connectionId")));
  revalidatePath("/app/settings/integrations");
  revalidatePath("/app/settings/email");
  revalidatePath("/app/settings/ai");
  revalidatePath("/app/settings/chat");
  revalidatePath("/app/developer");
}

// ---- Email (SMTP) -----------------------------------------------------------------------------

export async function createEmailAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const { ctx } = await integrationContext("integration.manage");
    { const refusal = privateOptInRefusal(formData.get("allowPrivate") === "on"); if (refusal) return { error: refusal }; }
    const r = await connectProvider(ctx, "smtp", {
      label: formData.get("label") ?? "",
      host: formData.get("host") ?? "",
      port: formData.get("port") ?? "",
      security: formData.get("security") ?? "starttls",
      username: formData.get("username") ?? "",
      password: formData.get("password") ?? "",
      from: formData.get("from") ?? "",
      recipients: formData.get("recipients") ?? "",
      events: formData.getAll("events").map(String),
      allowPrivateNetwork: formData.get("allowPrivate") === "on",
    });
    if (!r.ok) return { error: Object.values(r.errors).join(" ") };
    revalidatePath("/app/settings/email");
    revalidatePath("/app/settings/integrations");
    return { ok: "Email connection added. Use \"Check connection\" to test the server, then \"Send test\" to check the recipients." };
  } catch (e) {
    return fail(e);
  }
}

export async function toggleEmailAction(formData: FormData) {
  const { ctx } = await integrationContext("integration.manage");
  await setConnectionEnabled(ctx, "smtp", String(formData.get("connectionId")), formData.get("enable") === "1");
  revalidatePath("/app/settings/email");
  revalidatePath("/app/settings/integrations");
}

export async function removeEmailAction(formData: FormData) {
  const { ctx } = await integrationContext("integration.manage");
  await revokeConnection(ctx, "smtp", String(formData.get("connectionId")));
  revalidatePath("/app/settings/email");
  revalidatePath("/app/settings/integrations");
}

export async function testEmailAction(formData: FormData) {
  const s = await guard("integration.manage");
  await repo.queueEmailDeliveries(await db(), s.workspace.id, "email.test", { message: "This is a test email from SiteSense. If you can read it, email notifications work.", requestedBy: s.user.id }, String(formData.get("connectionId")));
  revalidatePath("/app/settings/email");
}

// ---- CompetitorGraph ----------------------------------------------------------------

export async function addCompetitorAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await guard("project.write");
    const d = await db();
    const site = await repo.getWebsite(d, s.workspace.id, String(formData.get("websiteId") ?? ""));
    if (!site) return { error: "Choose one of your websites." };
    const existing = (await repo.listCompetitors(d, s.workspace.id, site.id)).map((c) => c.url);
    const checked = checkCompetitorUrl(String(formData.get("url") ?? ""), site.url, existing);
    if (!checked.ok) return { error: checked.error };
    const maxPages = Number(formData.get("maxPages") || 100);
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > COMPETITOR_MAX_PAGES) return { error: `Page budget must be between 1 and ${COMPETITOR_MAX_PAGES.toLocaleString("en")}.` };
    const allowPrivate = formData.get("allowPrivate") === "on";
    if (allowPrivate && !s.can("integration.manage")) return { error: "Only owners and admins can allow a private-network competitor." };
    { const refusal = privateOptInRefusal(allowPrivate); if (refusal) return { error: refusal }; }
    if (!allowPrivate) {
      try {
        await assertPublicUrl(checked.url);
      } catch (e) {
        return { error: `${(e as Error).message}. SiteSense only crawls public addresses unless an admin allows a private network.` };
      }
    }
    const label = String(formData.get("label") ?? "").trim().slice(0, 120);
    const c = await repo.createCompetitor(d, s.workspace.id, { websiteId: site.id, url: checked.url, label, crawlMaxPages: maxPages, allowPrivateNetwork: allowPrivate, createdBy: s.user.id });
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "competitor.create", target: c.id, data: { url: checked.url, websiteId: site.id, allowPrivate } });
    revalidatePath("/app/competitors");
    return { ok: `Added ${checked.url}. Choose Crawl now to collect its pages.` };
  } catch (e) {
    return fail(e);
  }
}

export async function crawlCompetitorNow(formData: FormData) {
  const s = await guard("crawl.run");
  const d = await db();
  const c = await repo.getCompetitor(d, s.workspace.id, String(formData.get("competitorId")));
  if (!c) throw new Error("Competitor not found");
  const site = await repo.getWebsite(d, s.workspace.id, c.websiteId);
  const a = await propose(d, { workspaceId: s.workspace.id, projectId: site?.projectId, operation: "crawl.competitor", input: { competitorId: c.id }, trigger: "user", principal: s.principal });
  revalidatePath("/app/competitors");
  redirect(`/app/automation/${a.id}`);
}

export async function removeCompetitorAction(formData: FormData) {
  const s = await guard("project.write");
  const d = await db();
  const id = String(formData.get("competitorId"));
  if (await repo.deleteCompetitor(d, s.workspace.id, id)) {
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "competitor.delete", target: id });
  }
  revalidatePath("/app/competitors");
  redirect("/app/competitors");
}

// ---- Google Search Console -------------------------------------------------------------------

const GSC_PAGE = "/app/settings/search-console";

/** Starts the Google sign-in for Search Console: records a PKCE verifier and sends the browser to Google. */
export async function startSearchConsoleAction(formData: FormData) {
  const { s, ctx } = await integrationContext("integration.manage");
  const websiteId = String(formData.get("websiteId") ?? "");
  if (websiteId && !(await repo.getWebsite(ctx.db, s.workspace.id, websiteId))) throw new Error("Choose one of this workspace's websites");
  const url = await startSearchConsoleAuthorization(ctx, websiteId ? { websiteId } : {});
  redirect(url);
}

export async function selectSearchConsolePropertyAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const { ctx } = await integrationContext("integration.manage");
    const siteUrl = String(formData.get("siteUrl") ?? "");
    const websiteId = String(formData.get("websiteId") ?? "");
    if (!siteUrl) return { error: "Choose a Search Console property." };
    if (!websiteId) return { error: "Choose the website this property's data belongs to." };
    await selectSearchConsoleProperty(ctx, String(formData.get("connectionId")), siteUrl, websiteId);
    revalidatePath(GSC_PAGE);
    return { ok: `SiteSense will read ${siteUrl}. Choose "Sync now" to fetch the last 28 days.` };
  } catch (e) {
    return fail(e);
  }
}

export async function syncSearchConsoleNow(formData: FormData) {
  const s = await guard("crawl.run");
  const a = await propose(await db(), { workspaceId: s.workspace.id, operation: "gsc.sync", input: { connectionId: String(formData.get("connectionId")) }, trigger: "user", principal: s.principal });
  revalidatePath(GSC_PAGE);
  redirect(`/app/automation/${a.id}`);
}

export async function removeSearchConsoleAction(formData: FormData) {
  const { ctx } = await integrationContext("integration.manage");
  await revokeConnection(ctx, "google-search-console", String(formData.get("connectionId")));
  revalidatePath(GSC_PAGE);
  revalidatePath("/app/settings/integrations");
}

/** Turns JavaScript rendering on or off for a website and sets its per-crawl page cap. */
export async function updateRenderingAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await guard("project.write");
    const d = await db();
    const site = await repo.getWebsite(d, s.workspace.id, String(formData.get("websiteId") ?? ""));
    if (!site) return { error: "Website not found." };
    const renderJs = formData.get("renderJs") === "on";
    const renderMaxPages = Number(formData.get("renderMaxPages"));
    if (!Number.isInteger(renderMaxPages) || renderMaxPages < 1 || renderMaxPages > 500) return { error: "Pages to render must be a whole number from 1 to 500." };
    await repo.updateWebsite(d, s.workspace.id, site.id, { renderJs, renderMaxPages });
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "website.rendering", target: site.id, data: { renderJs, renderMaxPages } });
    revalidatePath(`/app/websites/${site.id}`);
    return { ok: renderJs ? `JavaScript rendering is on for up to ${renderMaxPages} pages per crawl.` : "JavaScript rendering is off." };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Re-enables a plugin that was disabled for repeated failures: here at once, and in every other process
 * (workers) within their next poll. Instance-wide, so it needs integration.manage. Audited.
 */
export async function reenablePluginAction(formData: FormData) {
  const s = await guard("integration.manage");
  const name = String(formData.get("name") ?? "");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid plugin name");
  const d = await db();
  await repo.requestPluginEnable(d, name, s.user.id);
  if (listLoadedPlugins().some((p) => p.name === name && p.health?.disabled)) enablePlugin(name);
  await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "plugin.reenable", target: name, data: {} });
  revalidatePath("/app/operations");
}
