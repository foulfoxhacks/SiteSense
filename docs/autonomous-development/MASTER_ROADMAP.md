# Master roadmap

The order follows dependencies. A module starts only when what it stands on is tested. The mandate's priority bands apply: foundation, then infrastructure, then intelligence, then growth, then autonomous operations; product quality is continuous.

## Phase A: Foundation and infrastructure (done)

1. Done: PostgreSQL verification (local PostgreSQL 17, full suite + e2e).
2. Done: Execution Fabric core (fencing, idempotency, concurrency keys, cancellation, reaping, worker registry, scheduler lease).
3. Done: **Packaging**: Dockerfile + compose (web, worker, PostgreSQL), systemd units, CI workflow running both test matrices. The image and compose stack are built and smoke-tested in CI; the systemd units are unverified (no systemd host).
4. Done: **External notifications**: signed webhooks (HMAC, retries through the fabric) and SMTP email (STARTTLS/TLS, AUTH, retries through the fabric). Needs no third-party account to test.
5. Done: **Integration framework**:
   - A typed contract: install, configure, authorize, validate, health, rate-limit detection, revoke, audit.
   - Encrypted credentials through `encryptSecret`.
   - The first provider is the generic webhook. It needs no credentials.
6. Done: **Per-provider quotas**: rate windows (N per period) on top of concurrency keys; used for webhook and email delivery per connection.
7. Done: **API tests**: automated tests for `/api/v1` (auth, scopes, rate limit, CSV).

Also finished in Phase A: a shared database rate limiter, `sitesense secrets rotate`, and a nonce-based Content Security Policy.

## Phase B: Core intelligence (done)

8. Done: JavaScript rendering (Playwright headless Chromium, optional per website, `render_pages` budget and per-crawl cap, every browser request through the SSRF guard, navigations/WebSockets/service workers refused, per-page caps; crawls run unrendered when Chromium is missing). Verified against local fixture sites locally and in CI (cycle 17).
9. Done: SiteAudit expansion: schema.org vocabulary and Google rich-result property checks for JSON-LD, canonical chains/loops/targets, sitemap canonicalization, hreflang code/target/duplicate/self checks, `robots none` and scoped X-Robots-Tag handling (cycle 12).
10. Done (verified against a mock; real Google verification needs an OAuth client): Search Console integration: OAuth 2.0 + PKCE provider with encrypted refresh tokens, refresh, revoke and health; `gsc.sync` on the fabric with pacing, request cap and a per-connection rate quota; rows stored with provenance observed / Google Search Console (cycle 14).
11. Done (verified against a mock; real Google verification needs an OAuth client): KeywordBrain from stored Search Console rows: per-query and per-page metrics with impression-weighted position, period comparison only over fully synced periods, striking distance, competing pages; no invented volumes (cycle 15).
12. Done: CompetitorGraph and backlink discovery from crawlable public data only: polite competitor crawls, page inventory, topic overlap counted in pages, links to your site observed in SiteSense's own crawls with provenance and lost tracking (cycle 13).
13. Done (verified against a mock; real Google verification needs an OAuth client): RankSense from stored Search Console positions (no SERP scraping): daily position history, week-over-week drops and gains with impression floors and full-coverage rule, one drop notification per website and week through notify/webhook/email, daily scheduled `gsc.sync` with a default policy rule and migration 0009 for existing workspaces (cycle 16).

## Phase C: Growth capabilities (done as far as credentials allow)

14. Done (verified against a mock; real verification needs an Anthropic API key): AI provider abstraction (Anthropic first), with budgets and evidence logging. `@sitesense/ai` generate(); Anthropic Messages API adapter on the integration contract, encrypted key, configurable model and prices, `ai_tokens` and `ai_cost_cents` budgets, every call logged, timeouts and retries (cycle 19). Other providers (OpenAI, Gemini, OpenRouter) not built.
15. Done (AnswerSense verified on local fixture sites; ContentForge verified against a mock, real verification needs an Anthropic API key): ContentForge and AnswerSense on top of it. AnswerSense is deterministic answer-engine readiness. ContentForge drafts (meta, brief, rewrite, answer) carry provenance and need human review; they are never published (cycle 20).
16. Partial (PublishPilot and the Mastodon provider done, verified against a mock; real verification needs a Mastodon access token; the other 11 social providers are not built, each blocked on official API access): social providers, one at a time, each blocked on official API access; PublishPilot always requires human approval. Drafts, review queue, approval of the exact content by an owner or admin (an approval record with a content hash), a scheduled `social.publish` job that re-checks the approval and the approver's role, cancel, a full audit trail, the `publish_posts` budget (0 by default) and a per-connection rate (cycle 22).
17. Done (verified against a mock; real verification needs a GitHub token, a Discord webhook and a Telegram bot token): developer growth (GitHub API) and community growth (Discord/Telegram bots). GitHub provider on the integration contract (encrypted token, free health check, rate-limit headers honoured); daily `github.collect` operation storing dated readings (stars, forks, watchers, open issues and PRs, releases, issues opened and closed in 7 days); Discord webhook and Telegram bot notification providers (encrypted secrets, health checks that never post, mentions off, retry_after honoured, rejected credentials not retried). Each notification is posted on its own; digests are not built (cycle 21).
18. Done: ConversionPilot (first-party event collection), experiments: tracking script without cookies or fingerprinting that honours DNT/GPC, collection endpoint limited by origin, size and shared rate limits with no IP stored, goals, funnels, two-variant experiments with server-checked deterministic assignment and a two-proportion test with honest "not enough data" states, retention. Verified end to end with a local fixture website (cycle 18).

## Phase D: Autonomous operations (done as far as credentials allow)

19. Done (verified against a mock; real verification needs a WordPress site URL and an Application Password): framework adapters with typed remediation hooks. `@sitesense/adapters`: nine typed patch operations, the SiteAdapter contract (detect, read, plan exact before/after edits, apply all-or-nothing, read back, inverse), path confinement. Static HTML and Next.js (plain metadata strings and static robots/sitemap files only; the rest refused with reasons) verified on local fixture projects; WordPress (REST API, Application Password, Yoast/Rank Math fields when exposed over REST, alt text and links in content) verified against a local mock. 21 audit checks mapped to remediations (cycle 23). The other 17 framework adapters are not built.
20. Done (verified against fixtures and a mock; real verification needs a WordPress site URL and an Application Password, or a real deployed site in an allowed folder): remediation with rollback and verification, gated by policy. Stored plans with exact diffs and a fingerprint; approval of that fingerprint by an owner or admin (never API keys or agents) or an explicit policy rule; remediations budget (0 by default); remediation.apply job with snapshot, all-or-nothing write, read-back, verification (adapter and live re-fetch with audit), automatic and manual rollback, cancel, crash resume; queue, diff, approve/reject and history UI; REST API to list and propose.
21. Done (verified on fixture projects; Next.js previews are source-level because building would run project code, and WordPress needs a staging site): Digital Twin (preview environments) for changes before they go live.
22. Done (MCP server verified with the official MCP client in-process, over HTTP through the route handler and over stdio as a child process; plugin SDK verified with the example plugin, including a live crawl in the running app; plugins have no sandbox, by design and documented): MCP server and plugin SDK, scoped by the same RBAC. `@sitesense/mcp` on the official SDK v2: nine tools (seven read; `crawl_start` through AutoPilot policy; `remediation_propose`, which never approves), API-key authentication with per-call scope checks, an audit row per call, Streamable HTTP at `/api/mcp` (stateless, Origin and size checks, shared API rate limits) and stdio via `sitesense mcp`. `@sitesense/plugins`: `definePlugin`, `loadPlugins` from `SITESENSE_PLUGIN_DIR` (web, worker, mcp), audit checks (namespaced, failures isolated), providers and adapters (built-ins cannot be replaced), rollback of a failed setup, trust warning; example plugin `examples/plugins/placeholder-text`.

## Phase E: Production validation, security hardening and autonomous operations (in progress)

Continues from the Phase D state without rewriting working systems. Verification levels are kept apart in every record: locally tested, simulated (mock), externally verified, production verified.

- **E1 Production verification** (done locally and in CI; open: systemd units started on a host, real email, a third-party MCP client):
  1. Done (cycle 27): real PostgreSQL: upgrades from every earlier schema version with data, migration rollback, concurrent migrations (defect found and fixed), backup/restore integrity of every table, damaged-file restores.
  2. Done (cycle 28): multiple worker processes under contention against one PostgreSQL (leases, fencing, idempotency and concurrency keys; each side effect exactly once); new fenced-write primitive.
  3. Done (cycle 28): queue recovery after hard termination of a worker mid-job, and a stalled worker refused after a reclaim.
  4. Done (cycle 29): Docker image with JavaScript rendering, built and smoke-tested in CI (a script-built page rendered as the unprivileged user).
  5. Done (cycle 29): systemd units verified with `systemd-analyze verify` and `security` (locally and in CI); two defects fixed, hardening raised. Starting them on a host is still open.
  6. Done (cycle 30): MCP server driven by the official client from a separate process, over HTTP to a running server and over stdio, locally and in CI.
  7. Done (cycle 30): email from a worker process against a local SMTP sink; real delivery needs the user's provider (INTEGRATION_STATUS.md lists what).
- **E2 Plugin isolation** (in progress): run plugins outside the server process with a capability API; a prerequisite for third-party plugins.
  1. Done (cycle 31): untrusted-by-default isolated runner (child process, permission model, module guard, empty environment), capabilities in the manifest approved by the policy, host-mediated `net.fetch`, limits (time, heap, Linux RSS, output, messages, fetch rate), ed25519 signatures and pinned hashes, auto-disable, adversarial escape tests on Windows and Linux; three defects found and fixed during verification (SECURITY_REVIEW S-32).
  2. Done (cycle 32): persisted plugin health and decisions visible in the app and API, a CLI to generate keys, sign, verify and hash plugins, an end-to-end crawl through a worker process with an isolated plugin.
  3. Done (cycle 33): Docker image on Node.js 26 (native network denial, smoke-tested in the image), re-enable from the app across processes.
- **Cycle 34 (inserted at the user's request): Better Auth sign-in** (passkeys, two-factor, Google/GitHub for existing users, Turnstile, Neon readiness). Done.
- **E3 Remediation reliability and persistent previews**: done (2026-12-29, merged, locally tested): site-level verification after apply with rollback; previews that survive worker restarts and kills. See E3_NOTES.md.
- **Security audit fixes**: done (2026-12-29, merged, locally tested). See AUDIT_FIXES.md.
- **E4 Integration expansion**: real authorization, capability detection, connection tests, rate-limit and retry handling, revocation for each provider; simulated services only in tests.
- **E5 Framework adapters**: done (2026-12-29, merged, locally tested on fixture projects): Next.js (beyond metadata strings), Astro, Cloudflare Workers and Pages, Express, Nuxt, SvelteKit, with integration tests and a capability matrix. See E5_NOTES.md.

## Continuous

Accessibility and responsive checks on every new screen, security review per cycle, docs kept in step with the capability matrix.
