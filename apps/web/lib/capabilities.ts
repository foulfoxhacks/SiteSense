/** Single source of truth for what this build does and does not do. Rendered in the app and kept in sync with docs/capability-matrix.md. */
export type CapState = "working" | "partial" | "not-built";
export interface Capability { area: string; name: string; state: CapState; note: string }

export const CAPABILITIES: Capability[] = [
  { area: "Crawling", name: "Scout crawler", state: "working", note: "robots.txt (RFC 9309), sitemaps and sitemap indexes, URL normalization, redirect chains, budgets, per-host rate limits, retries, checkpoint/resume, incremental conditional requests, SSRF protection on every hop." },
  { area: "Crawling", name: "JavaScript rendering", state: "not-built", note: "HTML-only. Playwright rendering is not wired in; pages that need JavaScript are audited as served." },
  { area: "Audit", name: "Technical SEO audit", state: "working", note: "About 45 deterministic checks with evidence: status codes, redirects, metadata, canonicals, sitemap/robots consistency, broken links, orphans, depth, mixed content, security headers, hreflang, structured data syntax, alt text, thin-content indicators. New/persisting/resolved tracking across crawls." },
  { area: "Audit", name: "Lab performance and Core Web Vitals", state: "not-built", note: "Only HTML-derived indicators (document size, render-blocking tags, one-off fetch time). No Lighthouse or field data." },
  { area: "Audit", name: "Schema.org validation", state: "partial", note: "Checks JSON-LD parses and declares @type; does not validate against schema.org vocabularies." },
  { area: "Duplicates", name: "DuplicateSense", state: "working", note: "Boilerplate exclusion, exact (hash) and near (MinHash/LSH + Jaccard) duplicates, per-page duplicate share, clusters, canonical candidates, internal page power, XML sitemap and CSV/JSON export. Semantic embeddings not implemented." },
  { area: "AutoPilot", name: "Policy engine and action lifecycle", state: "working", note: "Autonomy levels, scoped rules, risk caps, budgets, approvals, persisted lifecycle with events, bounded retries, verification, Growth Memory (repeated failures withdraw autonomy), scheduled recrawls." },
  { area: "AutoPilot", name: "Website remediation", state: "not-built", note: "No operation changes a website. Findings are recommendations. Framework adapters with typed remediation hooks are required first." },
  { area: "AutoPilot", name: "AI providers", state: "not-built", note: "No LLM integration. Everything shipped is deterministic and works without one." },
  { area: "Platform", name: "Auth, RBAC, workspaces, API keys", state: "working", note: "scrypt passwords, hashed session tokens, owner/admin/editor/viewer roles, workspace-scoped queries, hashed scoped API keys, login rate limiting, audit log." },
  { area: "Platform", name: "REST API", state: "partial", note: "Versioned read endpoints, crawl creation and CSV/JSON export with API-key auth and rate limits; OpenAPI document. Outbound webhooks for notifications." },
  { area: "Platform", name: "Job queue (Execution Fabric)", state: "working", note: "Durable PostgreSQL queue: leases with fencing, crash takeover, backoff, dead-lettering, idempotency keys, per-target concurrency limits, cooperative cancellation, worker registry and a single scheduler. Tested on PostgreSQL 17 with several worker processes. Used instead of BullMQ/Redis. No per-provider rate quotas yet." },
  { area: "Reliability", name: "Recovery supervisor", state: "working", note: "Independent process: health probes, bounded restarts with backoff, circuit breaker, incidents with evidence, verified resolution. No DNS/TLS monitoring of external sites yet." },
  { area: "Reliability", name: "Backup and restore", state: "working", note: "Logical backups of every table with schema-version checks, for embedded and PostgreSQL databases." },
  { area: "Analytics", name: "Search Console, Bing, rank tracking", state: "not-built", note: "No search data integrations. No keyword volumes, rankings or difficulty are shown anywhere, because none are collected." },
  { area: "Intelligence", name: "Keywords, competitors, backlinks, AI search visibility", state: "not-built", note: "KeywordBrain, CompetitorGraph, LinkPilot and AnswerSense are specified but not implemented." },
  { area: "Social", name: "Social analytics and publishing", state: "not-built", note: "No social network adapters. None of the 14 listed platforms are connected." },
  { area: "Developer", name: "Repository and community growth", state: "not-built", note: "GitHub, Discord and Telegram integrations are not implemented." },
  { area: "Experiments", name: "ConversionPilot, ViralLab, Digital Twin", state: "not-built", note: "No experiment runner, analytics collection or preview environments." },
  { area: "Integration", name: "Integration framework", state: "partial", note: "One provider contract with a registry, audited connect/health/revoke and encrypted credentials. Webhooks and email (SMTP) are connectable; OAuth providers are not built." },
  { area: "Integration", name: "Framework adapters, plugin SDK, MCP server", state: "not-built", note: "Standalone crawler mode works for any site. No in-framework adapters, plugin loader or MCP tools yet." },
  { area: "Notifications", name: "External delivery", state: "partial", note: "Signed webhooks (HMAC-SHA256) and plain-text email through your own SMTP server (STARTTLS/TLS, AUTH PLAIN/LOGIN). Both retry with backoff, are SSRF-checked and switch off after repeated failures. No Discord or Telegram delivery." },
];
