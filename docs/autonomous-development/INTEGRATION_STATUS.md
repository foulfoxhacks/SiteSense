# Integration status

No third-party integration is connected. Google Search Console, Anthropic, GitHub, Discord, Telegram and Mastodon are built and verified against local mocks only. Outbound webhooks and SMTP email are the only external delivery, and they go only to endpoints and mail servers a workspace owner or admin adds. This table records what each one needs before work can be verified. A missing credential blocks verification of that integration only, never the rest of the program.

| Integration | Needed for | Requirement | Status |
|---|---|---|---|
| PostgreSQL (self-hosted) | multi-process deployments | none | verified locally (17.12) |
| Generic signed webhooks | notifications | none (local receiver for tests) | **verified**; first provider on the integration contract (`@sitesense/integrations`) |
| SMTP | email notifications | an SMTP server (a local test server works) | **locally tested** against a local sink (STARTTLS, TLS, AUTH PLAIN/LOGIN, refusals), in the running app, and from a separate worker process on PostgreSQL (cycle 30); **not externally verified**: no real mail server or external recipient was used. What the user must supply: see "SMTP email" below |
| Google Search Console | keywords, rankings | Google Cloud OAuth client (`SITESENSE_GOOGLE_CLIENT_ID`/`SECRET`, `SITESENSE_PUBLIC_URL`) and a verified property; **the user has to create the client** | **implemented, verified against a local mock of Google's documented API only** (cycle 14); never run against Google |
| Bing Webmaster Tools | search data | API key; **user approval needed** | not started |
| Google / GitHub sign-in (Better Auth) | sign-in | OAuth clients (`SITESENSE_GOOGLE_AUTH_CLIENT_ID`/`SECRET`, `SITESENSE_GITHUB_AUTH_CLIENT_ID`/`SECRET`); **the user creates them** | **implemented, verified against a local mock** of the documented token/userinfo endpoints (cycle 34) |
| Cloudflare Turnstile | sign-in | `TURNSTILE_SITE_KEY`/`TURNSTILE_SECRET_KEY`; **the user creates the widget** | **implemented**; verified with a local siteverify mock, and in a browser with the real widget and siteverify using Cloudflare's published test keys (cycle 34) |
| Google Analytics 4 | conversion, traffic | OAuth; **user approval needed** | not started |
| Anthropic API | AI provider abstraction, ContentForge, AnswerSense | an API key from the user's Anthropic organization and agreed `ai_tokens` / `ai_cost_cents` limits; **approval needed (costs money)** | **implemented, not verified against Anthropic** (cycle 19): tested only against `tests/fixtures/anthropic-mock.ts`, which follows the documented shapes; never called the real API |
| GitHub | developer growth | a fine-grained personal access token (read-only Metadata and Issues) for the user's repositories; **the user has to create it** | implemented; verified against a local mock only (docs/developer-growth.md) |
| Discord | chat notifications | a webhook on a channel the user chooses; **the user has to create it** | implemented; verified against a local mock only |
| Telegram | chat notifications | a bot from @BotFather added to the user's chat; **the user has to create it** | implemented; verified against a local mock only |
| Mastodon | PublishPilot | an account and an access token (`write:statuses`, `read:accounts`) on an instance; **the user has to create them; approving a post publishes it publicly** | implemented; blocked on credentials; verified against a local mock only (docs/publish.md) |
| WordPress | remediation (framework adapter) | a site URL and an Application Password for a user who can edit pages and posts (WordPress 5.6+, https); Yoast SEO or Rank Math fields must be exposed over REST for SEO-field changes; **the user has to create the password; approving a remediation then changes the live site** | implemented; verified against a local mock only (docs/adapters.md) |
| Other social platforms (11) | social modules | official developer access per platform; publishing always needs human approval | not started |
| Playwright / Chromium | JavaScript rendering | `playwright-core` 1.66.1 (npm) and Chrome Headless Shell 161.0.8219.4 via Playwright's installer (approved 2026-12-23) | implemented; verified against local fixture sites (local and CI) |

Every provider below is also a `planned` entry in `packages/integrations/src/registry.ts`. Building one means replacing that entry with an `IntegrationProvider` and adding its tests.

Research record: each integration gets a section here before implementation, covering the official docs consulted, the auth model, rate limits, data-use restrictions, the decision, and its limitations.

## Google Search Console (cycle 14)

- Official docs consulted (2026-12-23):
  - OAuth 2.0 for web server apps: https://developers.google.com/identity/protocols/oauth2/web-server
  - PKCE parameters (native-app guide): https://developers.google.com/identity/protocols/oauth2/native-app
  - sites.list: https://developers.google.com/webmaster-tools/v1/sites/list
  - searchAnalytics.query: https://developers.google.com/webmaster-tools/v1/searchanalytics/query
  - Usage limits: https://developers.google.com/webmaster-tools/limits
- Auth model: authorization code + PKCE (S256), `access_type=offline`, `prompt=consent`, scope `webmasters.readonly`.
  - Endpoints: authorize `accounts.google.com/o/oauth2/v2/auth`, token `oauth2.googleapis.com/token`, revoke `oauth2.googleapis.com/revoke`.
  - The client secret is sent in the token request body, as Google documents.
- Rate limits: 1,200 QPM per site and per user, and 40,000 QPM / 30M QPD per project. There are also short-term (10-minute) and daily load limits, which rise with page+query grouping and long ranges. SiteSense paces requests at 200 ms or more, makes at most 40 requests per sync, and starts at most 24 syncs per connection per day.
- Gaps in the docs as read:
  - The exact HTTP status of quota errors is not stated. The mock and the code treat 429, and the reasons `rateLimitExceeded`/`quotaExceeded`, as retryable.
  - The `invalid_grant` status is not stated (RFC 6749 says 400).
  - The site resource's fields were not on the sites.list page. `siteUrl` and `permissionLevel` (siteOwner, siteFullUser, siteRestrictedUser, siteUnverifiedUser) are taken from the API's resource reference as remembered, and need checking against Google.
- Data-use: the data belongs to the property owner; SiteSense stores it in the workspace and shows it only to its members.
- Verification: `tests/search-console.test.ts` against `tests/fixtures/google-mock.ts`. Real verification needs an OAuth client the user creates; nothing was registered.

## Anthropic (cycle 19)

- **Docs consulted** (2026-12-23):
  - platform.claude.com/docs/en/api/errors (status codes, error body, `request-id`, `x-should-retry`, `retry-after`, `error.details.error_code`);
  - api/versioning and api/migration-2026-10-21 (`anthropic-version: 2026-10-21`; sampling parameters removed; a key in `x-api-key` is still accepted);
  - about-claude/pricing (per-model prices, cache multipliers, the Haiku 5.5 long-prompt tier).
- **Auth**: API key in `x-api-key`, stored encrypted.
- **Health**: `GET /v1/models/{model}`, which is free.
- **Rate limits**: honoured through `retry-after`; a spend-cap 429 is not retried.
- **Decision**: plain `fetch`, no SDK (TD-18).
- **Limitations**: non-streaming only (output up to 16,000 tokens); no prompt caching or batches yet; verified against a mock only.
- **To verify for real**, the user would:
  1. create a key;
  2. set small budgets;
  3. add the connection under Settings → AI;
  4. choose Check connection and Send test prompt.

## GitHub, Discord and Telegram (cycle 21)

- **Docs consulted** (2026-12-23):
  - docs.github.com:
    - REST API versions: `2026-03-10` is the newest, and it removed `rate` from `/rate_limit`, so use `resources.core`;
    - rate limits: `GET /rate_limit` does not count; 5,000 requests an hour for a token; on the primary limit, 403 or 429 with `x-ratelimit-remaining: 0`, wait for `x-ratelimit-reset`; on secondary limits, honour `retry-after`, else wait at least a minute;
    - repositories, releases, and search issues.
  - docs.discord.com:
    - Execute Webhook: `content` up to 2,000 characters, `allowed_mentions`, 204 without `wait`;
    - Get Webhook with Token: no other auth;
    - rate limits: a 429 body has `retry_after` in seconds and `global`; 10,000 invalid (401/403/429) requests in 10 minutes means an IP ban.
  - core.telegram.org/bots/api: `api.telegram.org/bot<token>/METHOD`; `{ok, result}` or `{ok: false, error_code, description, parameters.retry_after}`; `sendMessage` text of 1 to 4,096 characters, `link_preview_options`; `getMe`; `getChat`.
- **Auth**:
  - GitHub: Bearer token;
  - Discord: the secret is part of the webhook URL;
  - Telegram: the bot token is part of the path.
  - All are stored encrypted.
- **Decision**: plain `fetch`, no SDKs. The API origins are fixed unless the operator overrides them (TD-20).
- **Limitations**:
  - no GitHub App or OAuth flow (a pasted token only);
  - stars over time comes only from SiteSense's own readings, with no history from before the connection;
  - no digests;
  - verified against mocks only.
- **To verify for real**: see docs/developer-growth.md. Each needs a token or webhook created by the user. Nothing was created or posted.

## Mastodon (cycle 22)

- **Docs consulted** (docs.joinmastodon.org, 2026-12-23):
  - methods/statuses: `POST /api/v1/statuses` takes form data `status`, `visibility` and `language`, with `write:statuses`; `Idempotency-Key` is kept for up to 1 hour; 401 and 422 errors.
  - entities/Status: `id`, `uri` and a nullable `url`.
  - methods/accounts: `verify_credentials` needs `read:accounts` or `profile`; 401, 403 (account disabled or pending) and 422 errors.
  - methods/instance: public `/api/v2/instance` with `configuration.statuses.max_characters` and `characters_reserved_per_url`.
  - api/rate-limits: `X-RateLimit-Limit`, `-Remaining` and `-Reset`; 300 calls per 5 minutes per account. The status code for an exceeded limit is not stated; 429 is handled.
- **Auth**: a user access token (Bearer), stored encrypted.
- **Decision**: plain `fetch` through `safeFetch` (SSRF-checked, no redirects); posting only from the PublishPilot job (TD-21).
- **Limitations**: text posts only; no OAuth flow (a pasted token); verified against a mock only.
- **To verify for real**: a test account and token from the user (docs/publish.md). Nothing was created or posted.

## WordPress (cycle 23)

- Docs consulted (2026-12-23): REST API handbook, Authentication (https://developer.wordpress.org/rest-api/using-the-rest-api/authentication/): Application Passwords since 5.6, Basic auth, https only. The reference for pages, posts, settings, users/me and `meta` follows the handbook's endpoint reference as remembered; it was not re-read line by line in this cycle.
- Auth: HTTP Basic with user name and Application Password; the password is encrypted at rest and never logged. Every request goes through `safeFetch` with redirects off.
- Assumptions not verified against a real site: Yoast and Rank Math meta keys (`_yoast_wpseo_*`, `rank_math_*`) appear in REST `meta` only when registered with `show_in_rest`; Yoast `_yoast_wpseo_meta-robots-noindex` uses "1" for noindex and "2" for index; `yoast_head_json` is present when Yoast's REST output is on; `rest_route` fallback for sites without pretty permalinks is not built.
- Decision: SEO fields only through plugin meta; no post-title changes; JSON-LD, robots.txt and sitemaps refused.

## Model Context Protocol (cycle 26)

- Library: `@modelcontextprotocol/server` 2.6.0 (runtime), `@modelcontextprotocol/client` 2.6.0 (tests only). Read from the installed package's README and type definitions: protocol versions 2025-11-25 (latest) down to 2024-11-05, stateless Streamable HTTP for 2025-era clients, `serveStdio` for stdio.
- Verified with the SDK's own client: in-process, over HTTP through the route handler, and over stdio against the `sitesense mcp` child process. Not verified with a third-party AI application.
- Cycle 30, locally tested and in CI: `scripts/e2e-mcp.ts` runs as its own process with the official client against a **running** `next start` server over the network (Streamable HTTP, protocol 2025-11-25) and against `sitesense mcp` started as a child, both on PostgreSQL: the nine tools and nothing that approves, applies, rolls back, publishes or deletes; read tools return only the workspace's data; no key, a wrong key and a foreign Origin are refused (401 with `www-authenticate: Bearer`); a key without `crawl.run` cannot start a crawl; revoking a key refuses the next request on an open connection; `crawl_start` creates a queued AutoPilot action; every call is audited with its transport. Still not tried: Claude Desktop, Claude Code or an IDE as the client (needs the user to add the server to their own client).

## SMTP email (cycle 30)

- Level: **locally tested** only. Every test talks to `tests/fixtures/smtp-sink.ts` on 127.0.0.1 (plain, STARTTLS with AUTH PLAIN/LOGIN, implicit TLS; self-signed test certificate). Cycle 30 added a run where a separate worker process (the real `runWorker`) picks up a notification from PostgreSQL and delivers it over STARTTLS with sign-in, trusting the test certificate only through `NODE_EXTRA_CA_CERTS`.
- Never sent: no mail to a real provider or address. The program is not authorized to send real email.
- To verify for real, the user supplies (in Settings > Email of a workspace, or for a test run):
  1. An SMTP server they are allowed to relay through: host, port, and mode (`starttls` on 587, `tls` on 465; `none` only on a private network with "allow private network").
  2. Credentials for it: user name and password, or an app password / SMTP API key where the provider requires one (for example when two-factor sign-in is on). They are stored encrypted with `SITESENSE_SECRET_KEY`.
  3. A From address on a domain they control whose SPF and DKIM (and ideally DMARC) authorize that server, or delivery may be refused or filed as spam.
  4. One recipient address they control, to receive the test message.
  5. Their go-ahead to send that one message (the "Send test" button in Settings > Email), then a look at the received headers (`X-SiteSense-Delivery`, `Auto-Submitted`, SPF/DKIM results) to confirm.
- Known gaps until then: provider-specific rate limits and greylisting, DSN/bounce handling (not built), and certificate chains of real providers.
- No registration in any Claude or IDE configuration was made; users add the server to their client themselves.
