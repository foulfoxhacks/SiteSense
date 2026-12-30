import { NextResponse } from "next/server";

const err = { $ref: "#/components/schemas/Error" };
const resp = (desc: string) => ({ description: desc, content: { "application/json": { schema: { type: "object" } } } });
const errs = { "400": { description: "Invalid id or query parameter", content: { "application/json": { schema: err } } }, "401": { description: "Missing or invalid credentials", content: { "application/json": { schema: err } } }, "403": { description: "Missing scope", content: { "application/json": { schema: err } } }, "429": { description: "Rate limited (120 requests/minute per key)" } };
const idParam = (name: string) => ({ name, in: "path", required: true, schema: { type: "string", format: "uuid" } });

const spec = {
  openapi: "3.1.0",
  info: { title: "SiteSense API", version: "1.0.0", description: "Every endpoint is scoped to the API key's workspace. Values carry provenance; nothing is estimated unless labelled." },
  servers: [{ url: "/api/v1" }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "API key created in Settings > API keys (ss_...)" } },
    schemas: { Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } } },
  },
  paths: {
    "/websites": { get: { summary: "List websites", description: "Scope: project.read", responses: { "200": resp("Websites"), ...errs } } },
    "/websites/{id}/crawls": { post: { summary: "Request a crawl", description: "Scope: crawl.run. Subject to policies and budgets; returns the AutoPilot action and its authorization decision.", parameters: [idParam("id")], responses: { "202": resp("Action created"), "403": resp("Refused by policy or budget"), "404": resp("Not found") } } },
    "/crawls": { get: { summary: "List crawls", description: "Scope: audit.read", parameters: [{ name: "websiteId", in: "query", schema: { type: "string", format: "uuid" } }], responses: { "200": resp("Crawls"), ...errs } } },
    "/crawls/{id}/findings": { get: { summary: "Audit findings for a crawl", description: "Scope: audit.read", parameters: [idParam("id"), { name: "format", in: "query", schema: { enum: ["json", "csv"] } }, { name: "severity", in: "query", schema: { enum: ["critical", "high", "medium", "low", "info"] } }, { name: "state", in: "query", schema: { enum: ["new", "persisting", "resolved"] } }], responses: { "200": resp("Findings with provenance"), ...errs } } },
    "/crawls/{id}/sitemap.xml": { get: { summary: "XML sitemap of indexable pages", description: "Scope: audit.read", parameters: [idParam("id")], responses: { "200": { description: "sitemaps.org XML" }, ...errs } } },
    "/remediations": {
      get: { summary: "List website changes (remediations)", description: "Scope: audit.read. Snapshots are not included.", parameters: [{ name: "websiteId", in: "query", schema: { type: "string", format: "uuid" } }, { name: "status", in: "query", schema: { type: "string" } }], responses: { "200": resp("Remediations"), ...errs } },
      post: { summary: "Propose a website change", description: "Scope: project.write. Body: { websiteId, ops: [typed operations], findings?, title? }. The change is planned and stored with its exact diff; it is applied only after an owner or admin approves it in the app (or an explicit policy rule allows it). API keys cannot approve.", responses: { "201": resp("Planned remediation"), "200": resp("An identical open remediation already exists"), ...errs } },
    },
    "/remediations/{id}": { get: { summary: "Website change with its diff and approvals", description: "Scope: audit.read. verification.site reports the site-level check after writing: status (checked or not-run with a reason), the neighbourhood audited (pages, byReason, truncated, linkersFrom), regressionsOnChanged, regressionsElsewhere and narrowed groups; verification.afterRollback whether rolling back cleared them. previewState is the persistent preview record: state (queued, building, ready, holder-lost, expired, failed, closed, unsupported), url while served, expiresAt, adoptions (takeovers by another worker) and generation.", parameters: [idParam("id")], responses: { "200": resp("Remediation"), ...errs } } },
    "/adapters": { get: { summary: "Framework adapter capability matrix", description: "Scope: project.read. For every installed adapter (static, Next.js, Astro, Nuxt, SvelteKit, Express, Cloudflare, WordPress, plugins) and every typed operation: supported, partial with the condition, or unsupported with the reason.", responses: { "200": resp("Capability matrix"), ...errs } } },
    "/plugins": { get: { summary: "Plugins as loaded by each SiteSense process", description: "Scope: integration.manage. Instance-wide: mode (trusted, isolated, refused), the decision and its reason, integrity, granted and denied capabilities, checks, and for isolated plugins their health (runs, crashes, timeouts, limit kills, protocol violations, disabled).", responses: { "200": resp("Plugin reports"), ...errs } } },
    "/actions/{id}": { get: { summary: "AutoPilot action with event history", description: "Scope: project.read", parameters: [idParam("id")], responses: { "200": resp("Action"), ...errs } } },
  },
};

export function GET() {
  return NextResponse.json(spec);
}
