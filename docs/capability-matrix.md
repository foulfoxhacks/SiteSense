# Capability matrix

This file mirrors `apps/web/lib/capabilities.ts`, which the app renders at /app/capabilities. Update both together.

States:
- **working**: implemented, connected and covered by tests or a verified end-to-end run.
- **partial**: works within the limits stated.
- **not built**: absent. No screen pretends otherwise.

| Area | Capability | State | Notes |
|---|---|---|---|
| Crawling | Scout crawler | working | robots.txt (RFC 9309), sitemaps and indexes, normalisation, redirect chains, budgets, per-host rate limits, retries, checkpoint/resume, conditional requests, SSRF checks on every hop. |
| Crawling | JavaScript rendering | partial | Optional per website; headless Chromium via Playwright when installed (`docs/rendering.md`). First N pages per crawl rendered (default 50, `render_pages` budget). All browser requests go through the SSRF guard; navigations away, WebSockets and service workers refused; images/media/fonts skipped; per-page caps. Competitor crawls not rendered. Without Chromium: crawls run unrendered and say so. Tested against local fixture sites only. |
| Audit | Technical SEO audit | working | About 65 checks with evidence, including canonical chains/loops/targets, noindex from meta and X-Robots-Tag, and hreflang codes, reciprocity and targets; new/persisting/resolved across crawls. See [audit-checks.md](audit-checks.md). |
| Audit | Lab performance and Core Web Vitals | not built | Only HTML-derived indicators. No Lighthouse and no field data. |
| Audit | Schema.org validation | partial | JSON-LD only: parse errors, `@context`, `@type` against a built-in list of about 850 schema.org types, Google's required and recommended properties for 15 rich result types, ISO 8601 dates, breadcrumb positions. No microdata/RDFa, full vocabulary or value-type checks. |
| Duplicates | DuplicateSense | working | Exact and near duplicates, clusters, canonical candidates, page power, exports. No semantic embeddings. |
| AutoPilot | Policy engine and action lifecycle | working | Autonomy, rules, risk caps, budgets, approvals, events, retries, verification, Growth Memory, scheduled recrawls. |
| AutoPilot | Website remediation | not built | No operation changes a website. |
| AutoPilot | AI providers (Anthropic) | partial | **Implemented, not verified against Anthropic**: tested only against a local mock of the documented Messages API; needs an Anthropic API key to connect. Encrypted key, configurable model and prices, `ai_tokens` and `ai_cost_cents` budgets (0 by default), every call logged (prompt hash, model, tokens, cost, latency, outcome), timeouts and retries. Other providers not built. See [ai.md](ai.md). |
| Platform | Auth, RBAC, workspaces, API keys | working | |
| Platform | REST API | partial | Read endpoints, crawl creation, exports, OpenAPI, outbound webhooks. |
| Platform | Job queue (Execution Fabric) | working | PostgreSQL queue in place of BullMQ/Redis: leases with fencing, idempotency keys, concurrency keys, cooperative cancellation, worker registry, single scheduler. Tested on PostgreSQL 17 with multiple worker processes. Rate quotas (N starts per period per key) across workers; webhook and email deliveries use one per connection. |
| Reliability | Recovery supervisor | working | Process supervision only; no DNS/TLS monitoring of external sites. |
| Reliability | Backup and restore | working | Logical, schema-versioned. |
| Analytics | Google Search Console | partial: implemented, not verified against Google | Needs a Google OAuth client from the server administrator before anyone can connect. OAuth 2.0 + PKCE, offline access, read-only scope, encrypted tokens, refresh, revoke, property choice, health from a real API call, and a paced, request-capped, rate-limited sync of clicks/impressions/CTR/position per day, query and page. Verified only against a local mock of Google's documented API. See [search-console.md](search-console.md). |
| Intelligence | RankSense | partial | Positions from stored Search Console rows only (no SERP scraping): daily history per query; week-over-week drops and gains (3+ places, 20+ impressions in each fully synced week); one notification per website and week after a sync, through the notification list, webhooks and email (`notification.rank`). Daily scheduled sync. Verified only against a mock of Google. See [rankings.md](rankings.md). |
| Analytics | Bing | not built | No Bing data; no keyword volumes or difficulty are shown. |
| Intelligence | CompetitorGraph and discovered backlinks | partial | Competitor crawls with the same crawler (robots.txt, budget, 1 request/s default, SSRF checks); page inventory; topics shared with your latest crawl, counted in pages; links to your site observed on crawled competitor pages and your other websites, with the crawl they were seen in, and marked gone when removed. Not a backlink index. No SERP scraping, third-party link data or estimated metrics. See [competitors.md](competitors.md). |
| Intelligence | KeywordBrain | partial | From stored Search Console rows only: per-query and per-page clicks, impressions, CTR, impression-weighted position; period comparison when the previous period is fully synced; striking distance (8 to 20); competing pages. No volumes, difficulty or estimates. Empty until Search Console is connected and synced (which is verified only against a mock). See [keywords.md](keywords.md). |
| Intelligence | AnswerSense (answer readiness) | working | Deterministic, no AI: question headings and their answer passages, FAQ markup that is not visible, FAQ candidates, HowTo without steps, organization clarity. See [content.md](content.md). |
| Intelligence | LinkPilot | not built | |
| Growth | ContentForge (AI drafts) | partial | **Built, needs an Anthropic API key**; verified only against a local mock. Drafts with provenance (model, date, page, audit findings, crawl), human review, never published. See [content.md](content.md). |
| Social | PublishPilot | partial | Approval workflow working (drafts, review, owner/admin approval of the exact text, scheduled job re-checking the approval, cancel, audit, quotas). Mastodon built, blocked on credentials, verified only against a local mock. See [publish.md](publish.md). |
| Social | TrendScout, social analytics, the other 11 platforms | not built | Each platform needs official API access. |
| Developer | GitHub, Discord and Telegram growth | partial | Built, needs a token to connect. GitHub readings stored as dated observations; Discord and Telegram notification posts. Verified only against local mocks. No digests. See [developer-growth.md](developer-growth.md). |
| Experiments | ConversionPilot (first-party events, goals, funnels, A/B tests) | working | Tracking script served by SiteSense: no cookies, no fingerprinting, path only, nothing sent under DNT/GPC, no IP addresses stored; visitor ids only when the website opts into session or local storage. Ingestion limited to allowed origins, 2 KB, shared database rate limits, automated clients dropped. Goals, 2–6 step funnels, two-variant experiments (deterministic, server-checked assignment; pooled two-proportion z-test with "not enough data" below 100 visitors or 10 conversions per variant). Retention with automatic deletion. Verified end to end with a local fixture website. See [conversions.md](conversions.md). |
| Experiments | ViralLab, Digital Twin | not built | |
| Integration | Integration framework | partial | Provider contract, registry, audited lifecycle, health checks. Webhooks and email (SMTP) are connectable; no OAuth providers. |
| Integration | Framework adapters | partial | Static HTML and Next.js (local folders under allowed roots) and WordPress (REST API, Application Password). Typed changes only (title, description, canonical, robots meta, JSON-LD, alt text, links, robots.txt, sitemap.xml); each adapter refuses what it cannot change safely, with the reason. Static and Next.js tested on fixture projects; **WordPress built, needs a site URL and an Application Password**, verified only against a local mock. Not yet used to change a site. See docs/adapters.md. |
| Integration | Plugin SDK, MCP server | not built | |
| Notifications | External delivery | partial | Signed webhooks and SMTP email, both with retries, SSRF checks and auto-disable. Discord and Telegram posts are built, verified only against local mocks. |
