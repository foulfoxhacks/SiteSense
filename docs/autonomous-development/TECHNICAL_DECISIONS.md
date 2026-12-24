# Technical decisions

## TD-1: PostgreSQL job queue instead of BullMQ/Redis

One less service to self-host. Jobs commit in the same transaction scope as the data they act on. `FOR UPDATE SKIP LOCKED` plus leases gives at-least-once delivery. Fencing and idempotency make the effect exactly-once where it matters.

## TD-2: Serialize claims with a transaction-scoped advisory lock (2026-12-23)

Concurrency limits ("at most N running jobs per key") are race-prone with SKIP LOCKED alone: two workers can count the same running set at the same moment. A `pg_advisory_xact_lock` held only during the claim statement makes the count-and-claim atomic. It is simple and correct. The cost is serialized claims; see KNOWN_ISSUES #3.

## TD-3: Fence every outcome on the lease holder

`completeJob`, `failJob` and `markJobCancelled` succeed only for the worker named in `locked_by` while the job is `running`. A heartbeat that finds the lease gone aborts the job's work. This is the classic fencing-token approach; the worker id serves as the token.

## TD-4: Named leases for singletons

The Observation Agent scheduler must run once per interval no matter how many workers exist. A `leases` row taken with a conditional `INSERT ... ON CONFLICT DO UPDATE ... WHERE expired OR same holder` elects one holder. The lease lasts two intervals, so a crashed holder is replaced.

## TD-5: Real PostgreSQL for tests without Docker

Docker is not available on the development machine, so `embedded-postgres` provides official PostgreSQL binaries as an npm dev dependency. The test server script calls `initdb` and `postgres` directly instead of the package's wrapper. The wrapper cannot take a binary path, and the long-path workaround needs one.

## TD-6: Worker registry is runtime state

`workers` and `leases` are excluded from backups (`BACKUP_EXCLUDED`). A test fails when any new table is neither backed up nor explicitly excluded.

## TD-7: One integration contract, provider-owned storage

- **Contract:** every connectable provider implements `IntegrationProvider` in `@sitesense/integrations` (validate, connect, list, health, setEnabled, revoke). Each provider is registered once in `registry.ts`.
- **Lifecycle:** the app changes integrations only through `lifecycle.ts`. That layer:
  - refuses providers that are only planned
  - records health in `integration_health`
  - writes `integration.*` audit events

  Permission checks stay in the caller.
- **Storage is the provider's choice.**
  - Single-credential providers use the generic `integrations` table: encrypted credential, non-secret `config`, and several connections per provider allowed.
  - Webhooks keep their own tables. Forcing them into the generic table would have meant a data migration and gained nothing.
- **Planned providers:** they are `PlannedProvider` records listing what building them needs, so the Integrations page is generated from code and cannot claim more than exists.
- **Health:** results come only from real evidence. For example, webhook health comes from recorded delivery results, and a webhook that has never delivered reports `unknown`, not healthy.
- **Runtime state:** `integration_health` is excluded from backups.
- **Tests:** `registerProvider` exists for tests now and for the plugin SDK later.

## TD-8: Own SMTP client instead of a mail library (2026-12-23)

Email notifications need a small part of SMTP: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA. `packages/core/src/smtp.ts` does this in about 300 lines over `node:net`/`node:tls`. A library such as nodemailer would add a runtime dependency (supply-chain review, updates) for features we do not use (HTML, attachments, pooling, OAuth2). Writing our own also lets the client connect to the exact address the SSRF check approved, which a library that resolves the name again would not. Messages are plain text, UTF-8, base64 encoded, so no 8BITMIME or line-length handling is needed. Permanent refusals (5xx, refused sign-in) are recorded as failed without retries; temporary ones are retried by the fabric. Revisit if HTML email or OAuth2 (XOAUTH2) is needed.

## TD-9: Rate limits as fixed windows in PostgreSQL (2026-12-23)

Limits must hold across web replicas, and SiteSense has no Redis. A `rate_limits` row per limit name with `INSERT ... ON CONFLICT DO UPDATE` is atomic (the conflicting row is locked), costs one statement per request, and works the same on PGlite. Fixed windows allow up to twice the limit across a window boundary; for sign-in and API limits that is acceptable and much simpler than a sliding log. Names are stored as SHA-256 hashes so the table holds no emails or addresses. Expired rows are pruned on about 1% of hits.

## TD-10: Rate quotas recorded per claim, checked under the claim lock (2026-12-23)

"At most N starts per period per key" needs a record of starts. A `job_claims` row per claim (rate key, time) is exact, counts retries, and works with a sliding window by simply counting rows newer than `now() - period`. The check and the insert happen in the claim statement (a data-modifying CTE) under the existing advisory claim lock, so no two workers can both see room for the last slot. Jobs out of quota stay queued and are skipped, not failed. Alternatives: counting `started_at` on jobs misses retries; a token bucket per key needs its own locking. Rows older than the longest allowed period (one day) are pruned on each reap.

## TD-11: Nonce CSP with 'strict-dynamic'; styles without 'unsafe-inline' (2026-12-23)

Next.js 16 applies a nonce to its scripts when the request carries a CSP header with one, so `proxy.ts` sets the policy on the request and response. `'strict-dynamic'` lets the nonce'd loader start its chunks without listing them. Styles also dropped `'unsafe-inline'`: the app has no `<style>` tags (Tailwind and next/font emit CSS files) and its single inline `style` attribute, a progress bar on the duplicates page, became an SVG whose rect width is an attribute. Development keeps `'unsafe-eval'` and inline styles because React's dev tooling needs them. Static headers in `next.config.ts` no longer send a CSP for pages (two CSP headers would both apply); API routes and `/_next` assets get `default-src 'none'`.

## TD-12: CompetitorGraph from observed crawl data only (2026-12-23)

- Competitor crawls reuse the crawler and the AutoPilot operation path (`crawl.competitor`), so robots.txt, budgets, SSRF checks, the policy gate, concurrency keys and retries apply unchanged. Defaults are slower than for own sites (1 s, two at a time) and external link checks are off, so a competitor crawl never sends requests to the user's site or third parties.
- Competitor pages are stored as a summary (status, title, h1, words, topic terms), not full snapshots: enough for the inventory and topics, and much smaller.
- Topics are words and repeated phrases with heading weight, compared as page counts. No TF-IDF "scores" are shown, because a number without a unit invites reading it as search demand.
- Backlinks are only links SiteSense observed. Each row records the source (competitor or own website), the crawl that last saw it, first and last seen; it is marked lost only when its source page was fetched again without it. The unique key includes the source kind, so one link seen from both kinds of source keeps both records.
- `sameSite()` now compares the explicit port: different ports are different origins, and treating them as one made one fixture site crawl another.

## TD-13: Search Console on the integration contract (2026-12-23)

- OAuth fits the contract without changing it. `startSearchConsoleAuthorization` records the PKCE verifier and returns Google's URL. The callback passes `{ code, state }` to `connectProvider`, whose `validate` consumes the state and exchanges the code. The connection row is only created after a successful exchange with the right scope and a refresh token.
- No new dependency: `fetch` and `node:crypto` are enough for PKCE and the token, revoke and API calls.
- Google's endpoints are constants. Tests swap them through `configureSearchConsoleForTests`, an in-process call, so no environment variable can point tokens somewhere else.
- One connection is one Google authorization, one property and one SiteSense website. A second property means connecting again, which keeps a revoke scoped to one property.
- Rows are keyed by connection, property, date, query and page, and upserted, because Google revises recent days. The data is kept when a connection is removed: it was observed, and its provenance stays true.
- `Operation.rate` lets an operation ask for a fabric rate quota on its execute job. It is used for `gsc.sync` (24 per connection per day). In-run pacing (200 ms) and a request cap (40) keep each sync far below Google's per-minute limits.
- The OAuth callback lives under `/api/oauth/`, not `/api/v1/`: it is browser-session authenticated, not part of the API-key REST API, and it is not in the OpenAPI document.

## TD-14: KeywordBrain computes from sums, not stored averages (2026-12-23)

- SQL aggregates rows per query and page (sum of clicks, impressions, and position x impressions). The pure package `@sitesense/keyword-brain` derives everything else. CTR is recomputed from sums, and position is impression-weighted. Averaging stored CTRs or positions would weigh a day with 1 impression like a day with 1,000.
- The period ends on the latest stored day. A comparison is shown only when the previous period is fully covered by synced data, so missing data is never shown as a drop or as "new".
- The report loader is a subpath export (`@sitesense/keyword-brain/report`), so the analysis package stays free of database code and is unit-tested on plain rows.

## TD-15: RankSense uses Search Console positions only, with one notification per website and week (2026-12-23)

- Positions come only from stored Search Console rows. Scraping search results would break Google's terms and is not lawful-by-default, so it is not done.
- A week is judged only when both weeks are fully synced and a query has 20 or more impressions in each. Missing data never reads as a drop.
- After a successful `gsc.sync`, one notification is sent per website and week. It is deduplicated by `rank:<websiteId>:<last day>` over all time, not just notify()'s one-day window, so daily re-syncs of the same week do not repeat it. A failing check is logged and does not fail the sync, because a retry would fetch everything again.
- The daily sync is proposed by the scheduler tick and governed by policy. The new default rule for new workspaces is added to existing ones by a data-only migration (`0009_gsc_sync_policy.sql`, hand-written; its snapshot copies 0008). The migration skips any workspace that already has a `gsc.sync` rule, so an admin's choice is kept.

## TD-19: ContentForge and AnswerSense (2026-12-23)

- **AnswerSense is computed on read, from the stored crawl snapshots**, and is not stored. It is cheap and deterministic, and thresholds can change without a migration. Headings were added to the page extract (optional field) instead of re-parsing HTML, which is not stored. Older crawls show "Recrawl to check".
- **Answer passage = the first block after the heading.** Answer engines tend to quote the opening passage. The 10 and 80 word thresholds are options; the defaults follow common guidance of a short, direct answer before the detail.
- **Drafts keep both `body` and `generatedBody`**, so it is visible what a person changed. Sources are stored as data (page URLs, finding ids and check ids, crawl id and date, focus), not only as a label.
- **"Approved" means reviewed, not published.** PublishPilot (cycle 22) will be the only path to publishing, with its own approval records.

## TD-21: PublishPilot approval gate (2026-12-23)

- **The approval is a record, not a status.** Approval inserts a `social_post_approvals` row with the content hash the reviewer saw, the approver and their role. The status update and the insert happen in one transaction, conditional on the post still being in review with that hash.
- **The publish job checks again.** Under a row lock it requires: status scheduled, the publish time reached, and an approval whose hash equals the current content hash and whose approver is still an owner or admin (joined to memberships). A status alone, a changed row or a demoted approver publishes nothing. This defends against bugs and direct database edits as well as races.
- **New permission `post.publish`** for owners and admins only. `principalHas` refuses it to API keys and agents, so approval always needs a signed-in person.
- **Jobs on the Execution Fabric** (`social.publish`) with `runAt` for scheduling, an idempotency key per approval, a per-connection concurrency of 1 and a rate of 30 an hour. A job that starts early hands over to a new job at the publish time rather than spending attempts. Cancel is a conditional update plus `cancelJob`; whichever of cancel and the job's claim wins the row lock decides.
- **Duplicate safety**: Mastodon's `Idempotency-Key` is the post id on every attempt, and retries happen within its one-hour window.
- **Budget**: `publish_posts` (0 by default) is consumed just before posting and refunded on failure.

## TD-20: GitHub readings and chat notifications (2026-12-23)

- **GitHub readings are snapshots.** Counts come from `GET /repos`, releases and two search queries per repository, not from the stargazer list (one call per 100 stars). Each reading is a dated row, so trends come only from observations. The search API (30 a minute) gives exact issue counts in 2 requests.
- **Collection runs on the Execution Fabric** as the read-only `github.collect` operation, with a default allow rule like `gsc.sync`. It gets budgets, resumable progress, audit and the existing retry machinery. `failJob` gained a minimum delay so that a service's `retry-after` wins over the backoff.
- **Chat posts reuse notification routing.** `emitEvent` queues `chat_deliveries` for subscribed Discord and Telegram connections, the same way it queues email.
  - A rejected credential (a 4xx other than 408 or 429) is final and marks the connection as failing. Retrying it would add to Discord's invalid-request count, and a ban from that applies to the whole server.
  - Posts are plain text with mentions switched off, because notification text can include crawled content.
- **Fixed API origins.** The webhook URL is checked against Discord's host and path and only its id and token are kept, so a workspace cannot point the secret elsewhere. The base can be changed only by the operator, through environment variables, and the pages show it when it is.
- **Not built**: digests, a GitHub App or OAuth, and Discord bots (webhooks only).

## TD-18: AI provider abstraction and the Anthropic adapter (2026-12-23)

- **Plain `fetch` instead of `@anthropic-ai/sdk`.** The prompt for this phase asked for no new dependency where avoidable. The adapter needs one endpoint (Messages, non-streaming) and one free check (Models). It implements the documented retry rules itself: `x-should-retry`, `retry-after`, 0.5 to 8 s exponential backoff with jitter, 2 retries, and no retry on `enforced_spend_limit_reached`. Revisit if streaming, tool use or batches are needed; the SDK handles those better.
- **API version `2026-10-21`.** It is current per the docs. It rejects `temperature`, `top_p` and `top_k`, which SiteSense does not send. The key goes in `x-api-key`, which the API still accepts.
- **Default model `claude-opus-5-6`**; Sonnet 5.6 and Haiku 5.5 are offered; any other ID needs prices. Default prices were taken from the pricing page on 2026-12-23 and are configurable per connection.
- **Budgets: reserve, then settle.** The worst case (prompt at 3 characters per token, plus `max_tokens`) is reserved atomically, so concurrent calls cannot overspend, then corrected to the reported usage. `ai_cost_cents` is a new budget kind. Cents are charged from the day's running total of exact micro-dollar costs, so small calls are not each rounded up to a cent.
- **`ai_calls` stores no prompt text**, only a SHA-256, to avoid a second copy of crawled content and drafts. Callers that need the output store it themselves, with provenance (ContentForge, cycle 20).
- **Provider-neutral entry point** (`generate()` in `@sitesense/ai`). Adding OpenAI or others means a new adapter and connection type; callers do not change.

## TD-17: ConversionPilot privacy and statistics choices (2026-12-23)

- **No IP storage at all**, rather than truncated IPs. Nothing in the reports needs a location, and a truncated address is still personal data in many readings. The address is used only as a rate-limit key, which `rate_limits` stores as a SHA-256 hash that expires.
- **No identifier by default.** Without consent, visitor counts, rates, funnels and experiments are unavailable, and the UI says so rather than estimating them. Session or local storage ids are an explicit choice by the website owner, and the server enforces it (it drops ids for `none`).
- **Assignment is computed, not stored** on the client: `mix32(fnv1a(key:visitor)) mod n`, in the script and on the server. The server recomputes it and refuses mismatches, so exposures cannot be forged into the wrong variant. Plain FNV-1a was rejected after a test showed its low bit is input parity.
- **Pooled two-proportion z-test, two-sided, α = 0.05**, with a minimum of 100 visitors and 10 conversions and 10 non-conversions per variant. Below that, the result is "not enough data". No sequential correction; the risk of peeking is stated in the UI and the docs. A Bayesian or sequential method can come later; it was not added because the result must be one the user can check by hand.
- **Simple requests**: the script sends `text/plain` with `credentials: "omit"`, so browsers send no preflight and no cookies. `OPTIONS` is answered only for origins an enabled site accepts.
- **Retention on the scheduler tick** (one global DELETE per tick using each site's retention) rather than a separate job type: it is cheap with the `(site_id, received_at)` index and needs no new fabric job.
- **The experiments budget** (`resource_budgets.kind = experiments`, already in the schema) is used as "running at once", not consumed per day.

## TD-16: Playwright for JavaScript rendering (2026-12-23)

- The user approved the download on 2026-12-23. The dependency is `playwright-core` 1.66.1, pinned in `packages/renderer`. It has no install script, so pnpm-workspace.yaml `allowBuilds` needs no entry, and nothing downloads at `pnpm install`. The browser is Playwright's **headless shell** build (`install --only-shell chromium`). This is the smallest Chromium build that Playwright drives: Chrome Headless Shell 161.0.8219.4, a download of 145,688,335 bytes, plus ffmpeg (1,663,577) and winldd (128,684) on Windows, for 147,480,596 bytes in all. It unpacks to 343,458,965 bytes.
- The browser never fetches by itself. `context.route` answers the document from the crawler's HTML and fetches everything else with `safeFetch` (the crawler's SSRF guard). Refused navigations get a 204 so the document stays. The first implementation aborted them, which replaced the DOM with an error page; a test found this. WebSockets are closed by `routeWebSocket`, service workers are blocked, and each page gets a new context.
- The crawler takes an optional `render` hook, so `@sitesense/crawling` has no browser code. `crawl.website` creates the renderer only when the website opts in, and closes it in `finally`.
- A new budget kind, `render_pages`: 1,000 a day by default. New workspaces get it, and migration 0010 backfills existing ones. The cost of a crawl includes the per-crawl render cap.
- CI: Chromium is installed (cached) only in the PostgreSQL 17 job, which sets `SITESENSE_TEST_RENDER=1`. With the flag set, a missing browser fails the run rather than skipping. The PostgreSQL 16 job runs without Chromium and tests the "unavailable" path.
- Docker: no browser by default (`playwright-core` adds about 14 MB unpacked). `--build-arg SITESENSE_RENDERING=1` installs the headless shell with system libraries.
- Local development: `PLAYWRIGHT_BROWSERS_PATH` must point at a short folder (see SESSION_HANDOFF).

## TD-22: Framework adapters edit source text in place (2026-12-23)

- **Typed operations, exact edits.** Agents and people propose one of nine typed changes. An adapter turns them into edits that carry the full before and after content of each target. This is what a fingerprint covers and what a rollback restores; there is no free-form write.
- **Minimal diffs.** HTML is parsed with parse5 (through cheerio, already a dependency) only to get source offsets; edits splice the original text, so formatting, comments and unknown markup stay byte-for-byte. Re-serializing the DOM was rejected because it rewrites whole files.
- **Next.js through the TypeScript compiler API** (`typescript`, already in the lockfile, added as a runtime dependency of `@sitesense/adapters` and as a Next.js server external). A regex over source code was rejected as unsafe. Only string literals in a static `metadata` object are replaced, or one property is inserted; anything computed is refused.
- **WordPress over REST only**, with Application Passwords (core since 5.6). No XML-RPC, no plugin of our own, no database access. SEO fields only through Yoast or Rank Math post meta, and only when exposed over REST.
- **Local folders need an operator decision.** A web user with integration rights could otherwise make the server write into any folder; local adapters may only use folders inside `SITESENSE_ADAPTER_ROOTS` (default `<data dir>/sites`).

## TD-23: Remediation approvals are bound to a canonical plan fingerprint (2026-12-23)

- **What is approved is the plan, not the request.** A remediation stores the typed operations and the exact edits (full before and after content). The fingerprint is SHA-256 over canonical JSON (sorted keys) of adapter, site connection, operations and edits. Canonical JSON is required because PostgreSQL jsonb does not keep key order; hashing `JSON.stringify` output broke approvals after a round trip.
- **Same pattern as PublishPilot (TD-21).** Approval and status change in one transaction, conditional on the fingerprint the reviewer saw. The job gate re-hashes the stored plan and looks for a valid approval under `FOR UPDATE`: a person who is still owner or admin (memberships join), or a policy rule that still exists, allows, and covers medium risk. API keys and agents never hold `remediation.approve`.
- **The snapshot is the plan's "before" content**, checked against the site immediately before writing. If the site changed since planning, the job writes nothing. Rollback writes only if the site still holds exactly what SiteSense wrote.
- **Verification has two levels.** The adapter's own read of each page is always checked. Live verification, per site connection, fetches the pages with the crawler's SSRF-safe fetch and extraction and runs the audit on just those pages before and after. Site-level checks are excluded, and findings on pages that became indexable are reported, not treated as regressions.
- **Failure injection without product hooks.** Tests register a fault-injecting adapter through `registerAdapter`, the same API plugins use. No test-only branches in product code.

## TD-24: Digital Twins are served copies for static sites only (2026-12-23)

- **Static HTML is copied and served** by SiteSense's own static server on 127.0.0.1 (GET/HEAD, confined, no dot files, sandbox CSP). The plan's edits are applied to the copy with the same adapter, so the preview tests exactly the approved edits.
- **Next.js is not built.** `next build` executes the project's configuration, plugins and data fetching with SiteSense's privileges, needs its dependencies installed (and possibly network access), and takes minutes. That is arbitrary code execution from a folder an admin pointed at. Next.js previews are source-level instead: the adapter's reading of each changed page before and after, on a copy.
- **WordPress needs a staging site.** Copying a WordPress site (database, uploads, plugins) is out of scope; a staging site can be connected as its own website.
- **Crawls stay on the copy.** The crawler receives a `fetchImpl` that rejects any other origin, because the copy's pages and robots.txt still name the live site (canonical URLs, sitemaps).
- **Lifecycle in the worker process.** Previews are in-process (a cap, a timer that closes the server and deletes the copy). A stopped worker's copies are swept at the next worker start. Previews do not survive restarts.

## TD-25: MCP server on the official SDK v2; plugins are trusted in-process code (2026-12-23)

- **Official SDK, v2 split packages** (`@modelcontextprotocol/server` 2.6.0, client 2.6.0 for tests only). Writing the protocol by hand was rejected: version negotiation, JSON-RPC framing, Streamable HTTP and schema conversion are easy to get subtly wrong, and the SDK's own client is the reference to test against. v2 was chosen over the v1 `@modelcontextprotocol/sdk` because the server package has three dependencies (zod 4, `@opentelemetry/api`, the core package) instead of v1's express, hono, ajv and others. zod is a well-known validation library. Protocol: the server negotiates 2025-11-25 (latest) down to 2024-11-05; the SDK also accepts the newer per-request envelope format.
- **Stateless Streamable HTTP inside the Next.js app** (`/api/mcp`): every request carries its own API key, which goes through the REST API's verification and rate limits (shared `authenticateBearer`). The verified key becomes `authInfo`, and each request gets a fresh server bound to that key. No sessions to store or hijack. Scope changes and revocations apply to the next request. The session cookie is refused, as are browser requests from other origins (DNS rebinding) and bodies over 1 MB (counted after reading, so chunked bodies are covered).
- **stdio** is `sitesense mcp` with `SITESENSE_API_KEY`: the same server, authenticated once per process. With the embedded database it needs SiteSense stopped (PGlite allows one process); the HTTP endpoint has no such limit.
- **Tools reuse product paths, never new ones.** `crawl_start` calls AutoPilot `propose` (policy, budget, approval) and `remediation_propose` calls `proposeRemediation`. Nothing approves, applies, rolls back or publishes; API keys cannot hold those permissions anyway. Every call is audited (`mcp.tool`, with outcome ok, denied or error, and the transport). Internal error details go to the audit log, never to the client.
- **Plugins run in-process with full privileges.** A sandbox (worker threads, vm, isolates) was rejected for this version: node's `vm` is not a security boundary, and a real isolate would need a capability API for every registry. The documentation says so plainly, and the server logs the warning at load. What is enforced is containment of mistakes, not of malice: check ids are namespaced (`plugin.<name>.<check>`) so they cannot impersonate built-in checks; built-in adapters and providers cannot be replaced; a failing setup undoes its registrations; a throwing or malformed check is skipped and recorded; the entry file must be inside the plugin's folder.
- **Registries live on `globalThis`** (`Symbol.for` keys). Next.js can bundle a package once per route, and a module-level array would then be invisible to other routes. Found during the live check, along with a bundler rewriting the plugin `import()`, which is fixed with `webpackIgnore`/`turbopackIgnore` hints.

## TD-27: Fenced writes for job side effects (2026-12-23)

- Fencing was on the completion only (`complete`/`fail`/`cancel` check `locked_by` and `running`). A handler's own database writes were not fenced, so a worker that stalled past its lease could still write after another worker reclaimed the job.
- `withJobLease` locks the job row (`FOR UPDATE`) and requires `locked_by = me`, `status = running` and `locked_until >= now()` before running the caller's writes in that transaction, then renews the lease. Claims use `SKIP LOCKED`, so a reclaim cannot happen while the fenced write is in progress, and once `locked_by` has moved on the write is refused.
- The fencing token is the worker id (`hostname-pid`), not a counter. A counter (the attempt number) was considered; it would only matter if one worker id could run two attempts of the same job at once, which `runOnce` (one job at a time per worker) and unique ids for live processes rule out.
- Execution stays at least once. Exactly-once applies to database effects written through the fence; external effects (HTTP deliveries, posts) rely on idempotency keys, as before.

## TD-26: Migrations serialized by an advisory lock (2026-12-23)

- Several processes may run `migrate()` at once (web replicas, `SITESENSE_AUTO_MIGRATE=1` workers, `sitesense init`). Each step runs in its own transaction that first takes `pg_advisory_xact_lock(MIGRATION_LOCK)` and then re-checks the ledger, so a migration runs exactly once and the others wait. The ledger's `CREATE TABLE IF NOT EXISTS` runs under the same lock because it is not concurrency-safe in PostgreSQL.
- A session-level lock held across all migrations was rejected: with a connection pool the unlock may run on a different connection than the lock. Transaction-scoped locks release themselves, also when the process dies.
- PGlite supports the same lock function, so both drivers share the code path.

## TD-28: Untrusted plugins in a child process under Node.js's permission model (2026-12-23)

- Supersedes the "plugins are trusted in-process code" part of TD-25. Untrusted is the default; in-process execution remains for plugins an administrator marks trusted with a pinned hash or a trusted signature, so the cycle 26 SDK and its provider/adapter registries keep working.
- **One long-lived `node` child per plugin**, not `vm`, worker threads or an isolate library: `vm` and workers share the process and its privileges; isolates (isolated-vm) are native addons with their own escape history and no file system. A child process gets an OS-level process boundary for crashes and memory, and Node.js's permission model for files, processes, workers, addons, WASI, inspector and (Node.js >= 25) network. The runner script is passed with `-e`, so nothing has to be resolved on disk from the web app's bundle.
- **Two layers, tested separately.** The permission model is the boundary where Node.js enforces it; SiteSense's runner (module hooks and removed globals) is a second layer, and the only one for network access before Node.js 25 and for signals on every version. Because that layer is JavaScript inside the plugin's own realm, network isolation on Node.js < 25 is refused by default (`allowWeakNetworkIsolation` opts in). Support is detected by a behavioural probe (a DNS lookup in a permission-model child), not by version or `process.permission.has`, which gave a wrong answer on Node.js 24.
- **Capabilities are coarse and few** (`crawl.read`, `findings.emit`, `net.fetch`): granted = declared ∩ approved. Providers and adapters are not offered to isolated plugins: they hold credentials and write to sites, and a message-based proxy for them would be a large new attack surface; they stay trusted-only.
- **Asynchronous audit path.** Isolated checks run in `runAuditAsync` (crawl analysis, previews, remediation verification); the synchronous `runAudit` is unchanged for its existing callers. One run message per plugin per crawl serves all of its checks.
- **Integrity** is a hash of every file, signed with ed25519 (Node's built-in crypto; no key infrastructure), or pinned by the administrator. Files are re-verified before each process start. Policy is a JSON file outside the plugin folder; an invalid policy loads no plugins.
- Health is per process for now (cycle 32 persists it for the app).

## TD-29: Plugin status in the database; re-enable by polled requests; Docker on Node.js 26 (2026-12-23)

- **Status per process, in the database** (`plugin_status`): each process (web, each worker) owns its rows and replaces them whole, so there is no merge logic and a stopped process's rows disappear (graceful stop) or age out (a week). Health lives in each process because each runs its own plugin children; the table only reports it. Runtime state, so excluded from backups.
- **Re-enable by request rows, polled** (`plugin_enable_requests`, every 10 s) rather than LISTEN/NOTIFY: works the same on PGlite and PostgreSQL and needs no extra connection. Each process starts from the newest request that already exists (a fresh process has every plugin enabled) and applies each request once; times are on the database clock, truncated to milliseconds so they survive the round trip through JavaScript dates.
- **Docker on Node.js 26**: gives native network denial for isolated plugins in the default deployment. pnpm is installed with npm because Node.js 25+ dropped corepack. The rest of CI stays on Node.js 22 (the minimum supported) with the escape tests also on 24 and 26.

## TD-30: Better Auth inside SiteSense for sign-in (2026-12-23)

Context: the user asked for managed logins with Cloudflare Turnstile, Google, GitHub, passkeys and two-factor, with data on Neon. Neon's hosted auth (Better Auth as a service) has no passkeys, 2FA or captcha plugin yet, so the user chose the Better Auth library inside SiteSense.
Decision: Better Auth 1.7.32 with the Drizzle adapter on SiteSense's own database (`users` extended; `auth_sessions`, `auth_accounts`, `auth_verifications`, `auth_two_factors`, `auth_passkeys`). Password hashing stays SiteSense's scrypt (custom hash/verify), so no rehash is needed. Sign-up off and a `user.create.before` hook refusing all creations; accounts come from /setup, `sitesense init`, the Members page and `sitesense users add`. Linking keeps Better Auth's `requireLocalEmailVerified` default. Rate limiting stays in SiteSense's database limiter (Better Auth's is per-process memory); the client address is passed in a SiteSense-owned header. Secret: `BETTER_AUTH_SECRET` or derived from `SITESENSE_SECRET_KEY`, so upgrades need no new variable. Separate Google client for sign-in and Search Console (different scopes and consent). Better Auth transactions off (hooks use their own connection; the embedded database has one connection).
Consequences: one forced sign-in at upgrade; Better Auth becomes a security-critical dependency to keep updated; OAuth/Turnstile verified against mocks until the user supplies clients.
