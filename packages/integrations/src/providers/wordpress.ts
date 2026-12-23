/**
 * WordPress connection for remediation: one site, one user, one Application Password (Users →
 * Profile → Application Passwords, WordPress 5.6+). The password is AES-256-GCM encrypted and is only
 * used by approved remediations (packages/autopilot/src/remediation.ts) and by health checks, which
 * only read. Built and tested against a local mock of the REST API; it needs a real site URL and an
 * Application Password to be verified.
 */
import * as repo from "@sitesense/database";
import { WordPressAdapter, WordPressError, wordpressInfo, wordpressMe, wordpressSiteUrl } from "@sitesense/adapters";
import type { ConnectionSummary, IntegrationProvider, ProviderContext } from "../contract";

export const WORDPRESS_PROVIDER = "wordpress";

export interface WordPressSettings { siteUrl: string; username: string; allowPrivateNetwork: boolean; siteName: string; seo: string | null }
export function wordpressSettings(config: Record<string, unknown>): WordPressSettings {
  return { siteUrl: String(config.siteUrl ?? ""), username: String(config.username ?? ""), allowPrivateNetwork: config.allowPrivateNetwork === true, siteName: String(config.siteName ?? ""), seo: typeof config.seo === "string" ? config.seo : null };
}
export interface WordPressConfig extends WordPressSettings { label: string; appPassword: string }
type Row = Awaited<ReturnType<typeof repo.listIntegrations>>[number];

async function findRow(ctx: ProviderContext, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, WORDPRESS_PROVIDER)).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}
function summary(r: Row): ConnectionSummary {
  const s = wordpressSettings(r.config);
  return { id: r.id, providerId: WORDPRESS_PROVIDER, label: r.label, state: r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error", facts: [`${s.username} on ${s.siteUrl}`, s.seo ? `SEO plugin: ${s.seo}` : "no SEO plugin detected"], createdAt: r.createdAt };
}

/** Opens the adapter for a stored connection. */
export async function wordpressAdapterFor(ctx: ProviderContext, id: string) {
  const r = await findRow(ctx, id);
  if (!r || r.status !== "connected") return null;
  const pw = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
  if (!pw) return null;
  const s = wordpressSettings(r.config);
  return new WordPressAdapter({ siteUrl: s.siteUrl, username: s.username, appPassword: pw, allowPrivateNetwork: s.allowPrivateNetwork });
}

export const wordpressProvider: IntegrationProvider<WordPressConfig> = {
  kind: "available",
  id: WORDPRESS_PROVIDER,
  name: "WordPress",
  category: "websites",
  description: "Lets approved remediations change SEO fields (Yoast SEO or Rank Math, when exposed over REST), image alt text and links on a WordPress site. Nothing changes without an approval. Built and tested against a local copy of the documented REST API; needs a site URL and an Application Password to connect, and has not been verified against a real site.",
  auth: "password",
  capabilities: ["site.remediate"],
  managePath: "/app/remediation",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "siteUrl", label: "Site address", type: "url", required: true, help: "For example https://example.com (https is required)." },
    { key: "username", label: "WordPress user name", type: "text", required: true },
    { key: "appPassword", label: "Application Password", type: "secret", required: true, help: "Users → Profile → Application Passwords. Use a user that can edit pages and posts, not your login password." },
    { key: "allowPrivateNetwork", label: "Allow private network", type: "boolean", help: "Only for a site on your own network (http is then allowed)." },
  ],
  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const allowPrivateNetwork = input.allowPrivateNetwork === true || input.allowPrivateNetwork === "on" || input.allowPrivateNetwork === "true";
    let siteUrl = "";
    try { siteUrl = wordpressSiteUrl(String(input.siteUrl ?? ""), allowPrivateNetwork); } catch (e) { errors.siteUrl = (e as Error).message; }
    const username = String(input.username ?? "").trim();
    if (!username || username.length > 100 || /[:\s]/.test(username)) errors.username = "Enter the WordPress user name (no spaces or colons).";
    const appPassword = String(input.appPassword ?? "").trim();
    if (!/^[A-Za-z0-9 ]{16,80}$/.test(appPassword)) errors.appPassword = "Paste the Application Password WordPress showed (24 letters and digits, spaces allowed).";
    if (Object.keys(errors).length) return { ok: false, errors };
    const t = { siteUrl, username, appPassword, allowPrivateNetwork };
    try {
      const info = await wordpressInfo(t);
      const me = await wordpressMe(t);
      if (!me.canEditPages && !me.canEditPosts) return { ok: false, errors: { username: "This user cannot edit pages or posts." } };
      const label = String(input.label ?? "").trim().slice(0, 120) || `${info.name || new URL(siteUrl).host} (${username})`;
      return { ok: true, config: { label, appPassword, siteUrl, username, allowPrivateNetwork, siteName: info.name, seo: info.seo } };
    } catch (e) {
      const w = e as WordPressError;
      return { ok: false, errors: w.kind === "auth" ? { appPassword: `WordPress did not accept the user name and Application Password: ${w.message}` } : { siteUrl: w.message } };
    }
  },
  async connect(ctx, c) {
    const { label, appPassword, ...config } = c;
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, { provider: WORDPRESS_PROVIDER, label, config: { ...config }, secret: appPassword, capabilities: { "site.remediate": true }, createdBy: ctx.actorId }, ctx.secretKey);
    return { connection: summary(row) };
  },
  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, WORDPRESS_PROVIDER)).filter((r) => r.status !== "revoked").map(summary);
  },
  /** Reads the site index and the user; never writes. */
  async health(ctx, id) {
    const r = await findRow(ctx, id);
    if (!r) return null;
    if (r.status === "disabled") return { ok: false, state: "unknown", detail: "Turned off; no remediation can use it." };
    const pw = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!pw) return { ok: false, state: "failing", detail: "The stored Application Password is missing. Remove this connection and add it again." };
    const s = wordpressSettings(r.config);
    const t = { siteUrl: s.siteUrl, username: s.username, appPassword: pw, allowPrivateNetwork: s.allowPrivateNetwork };
    try {
      const info = await wordpressInfo(t);
      const me = await wordpressMe(t);
      await repo.updateIntegrationConfig(ctx.db, ctx.workspaceId, id, { siteName: info.name, seo: info.seo });
      if (r.status === "error") await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "connected", null);
      return { ok: true, state: "healthy", detail: `Signed in to ${info.name || s.siteUrl} as ${me.name}${info.seo ? `; ${info.seo} found` : ""}. Nothing was changed.` };
    } catch (e) {
      const w = e as WordPressError;
      if (w.kind === "auth") {
        await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "error", w.message);
        return { ok: false, state: "failing", detail: `WordPress did not accept the credentials: ${w.message}` };
      }
      return { ok: false, state: w.kind === "unsafe" ? "failing" : "degraded", detail: w.message };
    }
  },
  async setEnabled(ctx, id, enabled) {
    if (!(await findRow(ctx, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },
  /** Erases the Application Password. Revoke it in WordPress too. */
  async revoke(ctx, id) { return repo.revokeIntegration(ctx.db, ctx.workspaceId, id); },
};
