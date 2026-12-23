# Integration status

No third-party integration is connected. Google Search Console and Anthropic are built and verified against local mocks only. Outbound webhooks and SMTP email are the only external delivery, and they go only to endpoints and mail servers a workspace owner or admin adds. This table records what each one needs before work can be verified. A missing credential blocks verification of that integration only, never the rest of the program.

| Integration | Needed for | Requirement | Status |
|---|---|---|---|
| PostgreSQL (self-hosted) | multi-process deployments | none | verified locally (17.12) |
| Generic signed webhooks | notifications | none (local receiver for tests) | **verified**; first provider on the integration contract (`@sitesense/integrations`) |
| SMTP | email notifications | an SMTP server (a local test server works) | **verified** against a local sink (STARTTLS, TLS, AUTH PLAIN/LOGIN, refusals) and in the running app; no real mail server or external recipient was used |
| Google Search Console | keywords, rankings | Google Cloud OAuth client (`SITESENSE_GOOGLE_CLIENT_ID`/`SECRET`, `SITESENSE_PUBLIC_URL`) and a verified property; **the user has to create the client** | **implemented, verified against a local mock of Google's documented API only** (cycle 14); never run against Google |
| Bing Webmaster Tools | search data | API key; **user approval needed** | not started |
| Google Analytics 4 | conversion, traffic | OAuth; **user approval needed** | not started |
| Anthropic API | AI provider abstraction, ContentForge, AnswerSense | an API key from the user's Anthropic organization and agreed `ai_tokens` / `ai_cost_cents` limits; **approval needed (costs money)** | **implemented, not verified against Anthropic** (cycle 19): tested only against `tests/fixtures/anthropic-mock.ts`, which follows the documented shapes; never called the real API |
| GitHub | developer growth | GitHub App or token | not started |
| Social platforms (14) | social modules | official developer access per platform; publishing always needs human approval | not started |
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
