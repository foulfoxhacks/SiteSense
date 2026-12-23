# Implementation matrix

States, in order:
- **not started**
- **in progress**
- **implemented**: code exists.
- **tested**: automated tests pass.
- **integration verified**: exercised end to end with real processes and services.
- **production verified**: running in a real deployment; nothing has reached this yet.
- **blocked**: needs something outside the repository.

Code existing is not completion.

| Subsystem | State | Evidence / gap |
|---|---|---|
| Scout crawler (HTML) | integration verified | fixture-site tests; CLI and UI crawls; multi-worker e2e |
| JavaScript rendering | verified against local fixture sites | `tests/rendering.test.ts`: rendered DOM and script-only links, document served from the fetched HTML, SSRF block for page scripts, navigation/WebSocket refusal, request cap, render budget per crawl, `crawl.website` end to end with the budget; without Chromium, the crawl still succeeds. Browser tests run when `SITESENSE_TEST_RENDER=1` (the CI PostgreSQL 17 job). Browser check of the settings panel and a rendered crawl |
| SiteAudit (65 checks) | tested | `packages/site-audit/test` (audit + expansion fixture sites); used in e2e crawls. Structured data: JSON-LD only, built-in list of 847 schema.org types, Google required/recommended properties for 15 rich result types |
| DuplicateSense | tested | `packages/duplicate-sense/test` |
| AutoPilot policy + lifecycle | integration verified | `tests/autopilot.test.ts`; e2e on PostgreSQL |
| Growth Memory | tested | three-failure withdrawal test |
| Execution Fabric: queue, leases, fencing, retries, dead letters | integration verified | `tests/fabric.test.ts` on PGlite and PostgreSQL 17; `tests/fabric-processes.test.ts` (cycle 28) with real worker processes on PostgreSQL: contention (4 processes, 230 jobs, exactly-once side effects), SIGKILL mid-job, stalled workers fenced; fenced writes (`withJobLease`, `ctx.fenced`) |
| Execution Fabric: idempotency keys | integration verified | fabric + autopilot tests; 4 connection pools enqueuing the same 230 keys at once create 230 jobs (cycle 28) |
| Execution Fabric: concurrency keys | integration verified | fabric test; e2e "no two crawls of one website overlapped"; limit 1 and limit 2 groups across 4 worker processes, measured on the database clock (cycle 28) |
| Execution Fabric: cooperative cancellation | tested | autopilot test cancels a running crawl; UI "Stop" control has not been clicked in a browser |
| Execution Fabric: worker registry + scheduler lease | integration verified | registry showed killed workers as lost; lease tests |
| Execution Fabric: per-provider quotas | implemented, verified | `tests/quotas.test.ts`: one worker, 16 concurrent claimers on 4 PostgreSQL connections, window reset, retries count, with concurrency keys, a claim in flight on another connection (fails if the claim lock is removed); webhook and email deliveries carry per-connection quotas |
| PostgreSQL support | integration verified | full suite + e2e on PostgreSQL 17.12 (local, Windows) and PostgreSQL 16/17 in CI; upgrades from every earlier schema version with data, failing-migration rollback and concurrent migrations (`tests/pg-verification.test.ts`, cycle 27). No managed or remote server tested |
| PGlite embedded mode | integration verified | default; web + embedded worker |
| Auth, RBAC, API keys, audit log | tested | `tests/database.test.ts`; UI login verified |
| Shared rate limits (sign-in, API keys, invalid keys) | implemented, verified | `tests/rate-limit.test.ts` (two connections on PostgreSQL, 40 concurrent hits), `apps/web/test/login.test.ts`, `apps/web/test/api.test.ts`; 429 + Retry-After seen in the running app |
| REST API v1 + OpenAPI | implemented, verified | `apps/web/test/api.test.ts`: auth, scopes, isolation, 400/404/429, CSV safety, OpenAPI matches routes and scopes |
| Backup / restore | integration verified | round trip on both drivers; table-coverage guard test; cycle 27: all 48 tables compared by row count and row hash after restoring a database with a real crawl, re-backup stable, forced restore from damaged, truncated, foreign-table or other-schema files changes nothing |
| Recovery supervisor | integration verified | killed web process, restarted with incident record |
| Web dashboard | integration verified | all routes render; 320px and 1440px checked; light theme and focus checked |
| CLI | integration verified | init/doctor/crawl/audit/reports/backup/restore/users on real data; `secrets rotate`/`generate` run end to end on a fresh embedded database (dry run, wrong key, rotation, `--write-env`) |
| Secret key rotation | implemented, verified | `tests/secrets.test.ts` (4 tests, both drivers) + CLI run |
| Integration framework (contract, registry, lifecycle, health, revoke) | implemented, verified | `tests/integrations.test.ts`, `tests/email.test.ts`; webhooks and SMTP are connectable; browser check. OAuth flows are not built yet (no OAuth provider exists) |
| Framework adapters: static HTML, Next.js | implemented, verified on fixture projects | `tests/adapters.test.ts`: detect, read, plan, apply, read back, inverse restores byte-identical trees, conflict refusal, partial-write revert, minimal diffs, escaping, Next.js refusals (dynamic routes, client components, generateMetadata, computed values, spreads, JSX, robots.ts), path confinement (`..`, absolute paths, junctions inside and outside the root, root as a link, allowed roots). Not yet used by any product flow |
| Framework adapter: WordPress | implemented, verified against a mock only; needs a site URL and an Application Password | `tests/adapters.test.ts` and `tests/wordpress.test.ts` against `tests/fixtures/wordpress-mock.ts`: detection, Yoast fields, refusals, content edits, apply and rollback, auth failure, no redirects, private-address refusal, encrypted password, read-only health, isolation |
| Framework adapters: the other 17 (Astro, Hugo, Shopify, …) | not started | |
| CompetitorGraph + discovered backlinks | integration verified | `tests/competitors.test.ts` (fixture sites: robots, budget, SSRF refusal, lost links, isolation), `packages/competitor-graph/test`; browser check in the built app. Only pages SiteSense crawls; no SERP or third-party data |
| Google Search Console | verified against a local mock only | `tests/search-console.test.ts` with `tests/fixtures/google-mock.ts` (PKCE, state binding/expiry, refresh, invalid_grant, revoke, paging, pacing, quota retry, rate quota, isolation); browser check of the unconfigured/configured pages and callback errors. Not run against Google: needs an OAuth client |
| KeywordBrain | integration verified on stored rows; source data mock-verified only | `packages/keyword-brain/test` (fixture rows), `tests/keywords.test.ts` (database-backed report: periods, coverage, comparison, isolation); browser check with seeded local rows. Depends on Search Console, which is verified only against a mock |
| RankSense | integration verified on stored rows and the Google mock; not verified against Google | `packages/rank-sense/test` (windows, thresholds, impression floors, weighting, history), `tests/rank-sense.test.ts` (notification, webhook delivery, long dedupe, coverage rule, policy migration), `tests/search-console.test.ts` (scheduled tick → policy → queue → sync against the mock → notification and webhook delivery); browser check with seeded local rows |
| LinkPilot | not started | |
| Search Console / Bing / GA | not started | need OAuth credentials |
| AnswerSense | implemented, verified on fixtures | `tests/content.test.ts` (7 AnswerSense tests) and a browser check on a local Q&A fixture site; deterministic, no AI |
| ContentForge | implemented, verified against a mock only | `tests/content.test.ts` (10 tests: prompt, injection guard, truncation, provenance, sources, not-connected, budget, review gate with concurrency, edit rules, isolation, no publish path); 13 mutation checks; browser check against the mock: generate, edit, approve. Needs an Anthropic API key for real verification |
| PublishPilot (approval workflow) | implemented, verified | `tests/publish.test.ts`: roles, full flow with audit trail, approval bound to content, tamper and demotion refused by the gate, scheduling and early-start handover, cancel and its race, budget 0, retries with one post, 401/422, disabled connection, length and visibility, isolation; browser check |
| Mastodon provider | implemented, verified against a mock only; blocked on credentials | `tests/publish.test.ts` against `tests/fixtures/mastodon-mock.ts`: validation, SSRF refusal, no redirects, encrypted token, health without posting, length counting |
| GitHub provider and readings | implemented, verified against a mock only | `tests/growth.test.ts` (7) against `tests/fixtures/github-mock.ts`: validation, encrypted token, documented fields and headers, health, fabric collection and scheduling, rate-limit retry and resume, auth failure, isolation; browser check against the mock |
| Discord and Telegram notifications | implemented, verified against a mock only; no digests | `tests/growth.test.ts` (9) against `tests/fixtures/chat-mock.ts`: validation, encryption, health without posting, event routing, mentions off, length caps, 429 retry_after, permanent failures, missing credential, disabled/removed connections, isolation, test message; browser check against the mock |
| AI provider abstraction, Anthropic | implemented, verified against a mock only | `tests/ai.test.ts` (15) against `tests/fixtures/anthropic-mock.ts`: request headers and body, encrypted key, budgets reserved, refused and settled, running-total cent charging, retries (429 with retry-after, 529, 5xx, x-should-retry, spend cap, long retry-after), timeout, refusal, key rejected, health, disable, revoke, isolation; 13 mutation checks; browser check of Settings → AI against the mock server. Never run against Anthropic: needs an API key |
| Social modules (SocialSense, TrendScout, CreatorGraph, PublishPilot, EngageSense) | not started | |
| Developer / Community growth | not started | |
| ConversionPilot (events, goals, funnels, experiments) | integration verified | `packages/conversion-pilot/test` (statistics against independently computed references, assignment independence, script in a VM: DNT/GPC/automation send nothing, no storage by default, same variant as the server), `apps/web/test/conversions.test.ts` (route handlers: CORS, origins, size, opt-out, bots, shared rate limits, identity, exposures checked by the server, budget, retention on tick, isolation); browser check with a local fixture website. No production traffic |
| Experiments beyond A/B (ViralLab) | not started | |
| Digital Twin previews (static served; Next.js source-level) | implemented, verified on fixture projects | `tests/twin.test.ts` |
| Remediation with approval, verification and rollback | implemented, verified on fixture projects and a WordPress mock | `tests/remediation.test.ts`, `apps/web/test/api.test.ts`; real WordPress needs credentials |
| MCP server (stdio, Streamable HTTP) | implemented, verified with the official MCP client | `apps/web/test/mcp.test.ts` (in-memory and HTTP through the route), `tests/mcp-stdio.test.ts` (child process); `scripts/e2e-mcp.ts` from a separate process against a running server and `sitesense mcp` on PostgreSQL, locally and in CI (cycle 30); not tested with a third-party AI client |
| Plugin SDK (audit checks, providers, adapters) | implemented, verified with the example plugin | `tests/plugins.test.ts`; live crawl in the running app showed the plugin finding (cycle 26, trusted mode); since cycle 31 the example runs isolated on a real crawl in tests |
| Plugin isolation (untrusted plugins in their own process, capabilities, signatures, limits, health) | implemented, tested adversarially (locally tested on Windows, CI on Linux) | `tests/plugin-isolation.test.ts`: escape attempts through the runner and against the bare permission model, each asserting the specific block; Node.js 24 and 26 on Windows, 22/24/26 on Linux CI. Not yet: UI/API listing, persisted health, a CLI to sign plugins, a plugin catalogue. Not an OS sandbox |
| Webhook notifications | implemented, verified | signed, retried, SSRF-checked, auto-disabled; 7 tests + browser check |
| Email notifications (SMTP) | implemented, verified | `tests/email.test.ts` (17 tests) against a local SMTP sink: STARTTLS, implicit TLS, AUTH PLAIN/LOGIN, no downgrade, SSRF, header injection, retries, permanent refusals, auto-disable; browser check with a test email through the embedded worker; a separate worker process on PostgreSQL delivers over STARTTLS + AUTH (cycle 30). Locally tested only: no real mail server tested (INTEGRATION_STATUS.md lists what is needed) |
| Docker image + compose | implemented, verified | CI job `container` builds the image and brings up PostgreSQL + web + worker; health reports postgres and a running worker; `render-smoke.ts --expect-unavailable` in the default image |
| Docker image with rendering (`SITESENSE_RENDERING=1`) | implemented, verified in CI (cycle 29) | CI job `container-rendering`: image built, `scripts/render-smoke.ts` renders a script-built page and crawls a script-only link as the unprivileged user. No Docker host outside CI |
| systemd units | implemented, statically verified | `infrastructure/systemd/verify.sh` (systemd-analyze verify and security, exposure 3.1) locally under WSL and in CI job `systemd units`; port and ExecStart defects fixed (cycle 29). Never installed or started on a host |
| CI workflow | implemented, running | GitHub Actions on foulfoxhacks/sitesense: typecheck, tests on PGlite + PostgreSQL 16/17, web build, image build + compose smoke test, rendering image + render smoke, systemd unit checks |
| Linting | not started | no linter configured |
| Nonce-based CSP | implemented, verified | `apps/web/test/csp.test.ts`; built app checked in a browser: all pages hydrate with no violations, injected inline code blocked |
| Production security hardening | in progress | see SECURITY_REVIEW.md |
