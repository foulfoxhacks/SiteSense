# Current state

Last updated: 2026-12-29, branch `dev/adp`. This file describes only what works and has been checked. For per-feature status see [IMPLEMENTATION_MATRIX.md](IMPLEMENTATION_MATRIX.md).


## 2026-12-29: E3, E5, audit fixes, first production host

- **Deployed (production verified):** release 75c2c54 runs at https://sitesense.foulfoxhacks.dev on a 1 GB Ubuntu 24.04 VPS (systemd `sitesense.service`, Caddy with HSTS), on Neon PostgreSQL 18, with Better Auth, Turnstile (real widget) and a GitHub App. `/api/health` and `sitesense doctor` pass there. The web build is made off the host (WSL) because a build on the host exhausted its memory. The merged work below is **not deployed yet**.
- **E3 (merged, locally tested):** site-level verification after apply with automatic rollback, and persistent Digital Twin previews that survive worker kills. Details: [E3_NOTES.md](E3_NOTES.md).
- **E5 (merged, locally tested):** Astro, Nuxt, SvelteKit, Express and Cloudflare Workers/Pages adapters, a fuller Next.js adapter, `set-redirect`/`set-header` operations and a capability matrix (`GET /api/v1/adapters`, `/app/remediation/adapters`). Details: [E5_NOTES.md](E5_NOTES.md), [../adapters.md](../adapters.md).
- **Security audit fixes (merged, locally tested):** SSRF guard (IPv6 encodings, DNS rebinding, ports), no silent embedded database in production, captcha before per-email limits, sign-in mail only through the instance sender, API key creator checks, an instance switch for private networks, supervisor restart fixes, owner-only env files, `/api/health` details only for the supervisor or signed-in users, `robots.txt`. Details: [AUDIT_FIXES.md](AUDIT_FIXES.md).
- **Checks on the merge (Windows):** typecheck and `tsc -p apps/web` clean; 579 passed, 20 skipped, 2 failed of 601. The two failures are `tests/plugins-cli.test.ts` and `tests/users-cli.test.ts` hitting the 120 s timeout in the parallel run; each passes alone (83 s and 51 s). Each `sitesense` start takes 6-8 s on this machine with tsx, so these child-process tests sit near the limit. CI on Linux is the reference.

## Health

| Check | Result | Where |
|---|---|---|
| Unit + integration tests, PGlite | 377/377 pass without Chromium (11 skipped: the rendering tests and PostgreSQL-only tests); with Chromium and SITESENSE_TEST_RENDER=1 the rendering tests run too (cycle 29) | `pnpm test` |
| Same suite, real PostgreSQL 17.12 | 383/383 pass without Chromium (5 rendering tests skipped) (cycle 29) | `SITESENSE_TEST_PG_URL=... pnpm test` (see [TEST_HISTORY.md](TEST_HISTORY.md)) |
| Schema upgrades from every earlier version, with data | passed on PGlite and PostgreSQL 17.12 (cycle 27) | `tests/pg-verification.test.ts` |
| Concurrent migrations (six connections, one database) | passed on PostgreSQL 17.12 after a fix (cycle 27) | `tests/pg-verification.test.ts` |
| Backup → restore → compare every table (counts and row hashes) | passed on PGlite and PostgreSQL 17.12 (cycle 27) | `tests/pg-verification.test.ts` |
| Sign-in (Better Auth, cycle 34) | every method tested: password with legacy hashes, passkeys (software authenticator), TOTP and backup codes, Google/GitHub (local OAuth mock), Turnstile (local siteverify mock; browser check with the real widget and Cloudflare's test keys), linking rules, no self-registration, revocation, rate limits; legacy-data migration on PGlite and PostgreSQL 17 | `tests/auth.test.ts`, `tests/pg-verification.test.ts` |
| PostgreSQL over TLS with channel binding (Neon-style URL) | passed against a local TLS-only PostgreSQL 17 (cycle 34) | `tests/pg-tls.test.ts` |
| Typecheck | clean | `pnpm typecheck` |
| Web production build | succeeds | `pnpm --filter @sitesense/web build` |
| Multi-worker end to end on PostgreSQL | passed | `scripts/e2e-multiworker.ts` with two `apps/worker` processes |
| Webhook delivery in the running app | passed | Settings → Webhooks → Send test, received signed by a local receiver |
| Email delivery in the running app | passed | Settings → Email → Check connection and Send test, received by a local SMTP sink |
| Docker image + compose stack | passed in CI | GitHub Actions `container` job (also: rendering reported unavailable and a crawl still succeeds in the default image) |
| Docker image with JavaScript rendering | CI job added (cycle 29); result recorded in TEST_HISTORY | GitHub Actions `container-rendering` job: a script-built page rendered inside the image |
| systemd units | checked, **not run** | `systemd-analyze verify`/`security` locally (WSL, systemd 255) and in CI (`infrastructure/systemd/verify.sh`); never installed or started on a host |
| Plugin isolation escape tests | pass on Windows with Node.js 24 and 26, and on Linux in CI with 22, 24 and 26 (cycle 31, run 51456768605) | `tests/plugin-isolation.test.ts` |
| Worker crash recovery on PostgreSQL | passed | worker killed mid-crawl, job reclaimed after the lease expired, action succeeded on attempt 2; automated since cycle 28 (`tests/fabric-processes.test.ts`, SIGKILL mid-job) |
| Several worker processes under contention | passed on PostgreSQL 17.12 (cycle 28) | `tests/fabric-processes.test.ts`: 4 processes, 230 jobs, each side effect exactly once, concurrency limits held, stalled workers fenced |

## What works

- **Sign-in**: Better Auth inside SiteSense (docs/authentication.md): email and password, passkeys, TOTP two-factor, optional Google/GitHub for existing users, optional Turnstile; members added by administrators or the CLI.

- **Crawling**: robots.txt, sitemaps, redirect chains, budgets, rate limits, retries, checkpoint/resume, conditional requests, SSRF checks on every hop. HTML only.
- **Technical audit**: 65 checks with evidence; new/persisting/resolved tracking. Includes schema.org vocabulary and Google rich-result property checks for JSON-LD, canonical chains/loops/targets, hreflang codes and targets (docs/audit-checks.md).
- **Crawler** also fetches same-site canonical and hreflang targets that are not linked, and reads `robots none` and crawler-scoped `X-Robots-Tag`.
- **JavaScript rendering** (optional per website, headless Chromium, SSRF-guarded; docs/rendering.md).
- **RankSense**: Rankings page (position history, weekly drops and gains), drop notifications via notify/webhook/email, daily scheduled Search Console sync (docs/rankings.md).
- **KeywordBrain**: Keywords page from stored Search Console rows (per query/page metrics, period comparison, striking distance, competing pages; docs/keywords.md).
- **Search Console** (verified against a local mock only; needs a Google OAuth client): OAuth 2.0 + PKCE connection, encrypted tokens, refresh, revoke, health, property choice, and `gsc.sync` storing rows per day, query and page (docs/search-console.md).
- **CompetitorGraph**: polite competitor crawls (`crawl.competitor`), page inventory, topics shared with the user's latest crawl (page counts), links to the user's websites observed on competitor pages and the workspace's other websites, with provenance and lost tracking (docs/competitors.md).
- **DuplicateSense**: exact and near duplicates, clusters, page power.
- **AnswerSense and ContentForge** (Answer readiness; Content drafts): deterministic answer-engine checks, and AI drafts with provenance and human review that are never published (docs/content.md).
- **AI provider abstraction**: `@sitesense/ai` generate() with the Anthropic Messages API adapter (plain fetch), encrypted key, `ai_tokens` and `ai_cost_cents` budgets (off by default), call log, retries and timeouts; Settings → AI (docs/ai.md). Verified against a local mock only; needs an Anthropic API key.
- **PublishPilot** (docs/publish.md): drafts, review, approval of the exact text by an owner or admin, scheduled publish jobs that re-check the approval, cancel, audit trail, quotas. Mastodon is the only provider, verified against a local mock only and blocked on credentials.
- **Developer growth and chat notifications** (verified against local mocks only; each needs a token from the user): GitHub readings stored as dated observations, daily on the Execution Fabric; Discord webhook and Telegram bot posts for subscribed notifications (docs/developer-growth.md).
- **ConversionPilot**: first-party tracking script and collection endpoint (no cookies, no IPs stored, DNT/GPC honoured, origins, size and rate limits), goals, funnels, two-variant experiments with a correctly computed two-proportion test, retention (docs/conversions.md).
- **MCP server** (cycle 26; docs/mcp.md): nine tools over Streamable HTTP (`/api/mcp`) and stdio (`sitesense mcp`), authenticated with API keys, scope-checked and audited per call; it can request crawls and propose changes but never approve. Verified with the official MCP client.
- **Plugin SDK** (cycle 26; docs/plugins.md): audit checks, integration providers and framework adapters from `SITESENSE_PLUGIN_DIR`, with an example plugin.
- **Plugin isolation** (cycle 31; docs/plugins.md, SECURITY_REVIEW S-32): untrusted by default; each untrusted plugin runs in its own Node.js process under the permission model (own folder read-only; no writes, processes, workers, addons, environment; network denied natively on Node.js 25+, by SiteSense's guard only before that and then only with `allowWeakNetworkIsolation`), with capabilities the policy approves, ed25519 signatures or pinned hashes, limits and auto-disable. Verified by adversarial tests on Windows (Node.js 24 and 26) and Linux CI (22, 24, 26). Not an OS sandbox. Trusted plugins (marked by an administrator) run in-process with full privileges. Cycle 32: each process's decisions and health are in `plugin_status`, shown to administrators under Health & recovery and at `GET /api/v1/plugins`; `sitesense plugins keygen|sign|verify|hash|list`; a worker process runs an isolated plugin on a real crawl (PostgreSQL test). Cycle 33: administrators re-enable disabled plugins across processes; the Docker image runs Node.js 26 (native network denial for isolated plugins).
- **Digital Twin previews** (cycle 25; docs/previews.md): try a change on a served copy of a static project (127.0.0.1, capped, expiring) with a before/after audit; Next.js at source level.
- **Remediation** (cycle 24; docs/remediation.md): typed changes to connected websites with stored diffs, approval of the exact plan, budget, verification and automatic rollback. Verified on fixture projects and a WordPress mock only.
- **Framework adapters** (cycle 23; docs/adapters.md): static HTML and Next.js on local folders under allowed roots (verified on fixture projects), WordPress over REST with an Application Password (verified against a mock only). Typed changes planned as exact before/after edits, applied all-or-nothing, read back and reversible. Not yet used to change a site.
- **AutoPilot**: policy gate, lifecycle with events, verification, Growth Memory, scheduled recrawls. The only operations are crawl and re-analyse; it changes no website.
- **Execution Fabric** (new in this cycle):
  - Durable queue with leases, priorities, backoff and dead-lettering.
  - Every completion is fenced on the lease holder.
  - Idempotency keys; one job per AutoPilot action.
  - Concurrency keys: one action per target at a time, across all workers.
  - Rate quotas: at most N starts per period per key, across all workers (webhooks 60/min, email 20/min per connection).
  - Cooperative cancellation of running jobs.
  - Reaping of jobs that crash on their final attempt.
  - Worker registry with running/stopped/lost states.
  - A named lease, so exactly one worker runs the scheduler.
- **Webhooks**: signed outbound notifications with retries, SSRF checks, a delivery log and a settings page.
- **Email (SMTP)**: notifications as plain-text email through the workspace's own SMTP server. STARTTLS or TLS with certificate checks, AUTH PLAIN/LOGIN, retries, SSRF checks, auto-disable, real connection checks, a delivery log and a settings page.
- **Integration framework**: one provider contract with a registry, audited lifecycle, stored health checks and encrypted credentials. Webhooks and SMTP are connectable; the other 24 are listed as planned with what they need.
- **Packaging**: Docker image and compose stack (verified in CI), the rendering image variant (CI), CI workflow; systemd units checked with systemd-analyze but never started on a host.
- **Rate limits** in the database, shared by all web processes: sign-in (per address and email, and per email), API keys, and invalid keys (per address and overall).
- **Secret key rotation**: `sitesense secrets rotate` re-encrypts all stored credentials in one transaction, with a dry run.
- **Platform**: auth, four roles, workspaces, scoped API keys, audit log, REST API + OpenAPI, CSV/JSON exports, logical backup/restore, recovery supervisor, web dashboard, CLI.

## What does not exist yet

Everything listed as `not started` in the implementation matrix: social modules other than PublishPilot with Mastodon, ViralLab, lab performance and Core Web Vitals, analytics integrations (GA4, Bing), OAuth-based integrations other than Search Console, AI providers other than Anthropic, a plugin catalogue or plugin UI.

## Whole-project status (end of Phase D, 2026-12-23)

**Works and verified locally** (tests on PGlite and PostgreSQL 17, CI on PostgreSQL 17 and 16, browser checks): crawling and rendering, the technical audit, DuplicateSense, CompetitorGraph, AnswerSense, ConversionPilot, AutoPilot and the Execution Fabric, webhooks and SMTP email, the REST API, backup and restore, secret rotation, framework adapters and remediation on local static and Next.js projects, Digital Twin previews of static projects, the MCP server and the plugin SDK.

**Verified only against local mocks** (each needs a credential from the user to verify for real): Search Console, KeywordBrain and RankSense (a Google OAuth client), the Anthropic AI provider and ContentForge (an Anthropic API key), PublishPilot with Mastodon (an access token), GitHub, Discord and Telegram (a token, a webhook and a bot), WordPress adapters and remediation (a site URL and an Application Password, ideally on staging).

**Checked but not run**: systemd units (systemd-analyze locally and in CI; never started on a host). **Verified in CI only**: the Docker image variant with rendering.

**Not verified**: real email delivery (needs the user's SMTP provider), Next.js remediation on a deployed site (needs a build and deploy by the user), the MCP server with a third-party AI client, remediation on a real deployed website.

**Needs credentials or approval before it can do anything real**: everything in the mock-only list, plus Bing and GA4. Approving publishing or remediation on a real site is the user's decision.
