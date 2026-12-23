# Known limitations and continuation point

## Limitations of what is built

- **JavaScript rendering is optional and partial.** It is off by default, needs Chromium on the server, and renders only the first pages of each crawl (see [rendering.md](rendering.md)). Pages past that cap, and competitor pages, are audited as served.
- **Performance checks are indicators, not measurements.** The checks are document size, render-blocking tags and the fetch time of one request. No Lighthouse, Core Web Vitals or field data.
- **PostgreSQL is verified locally and in CI only.** The full test suite passes on PostgreSQL 17.12 on the development machine and on PostgreSQL 16 and 17 in CI, including upgrades from every earlier schema version and tests with several real worker processes (contention, a worker killed mid-job, a stalled worker). No managed or remote PostgreSQL service has been tested.
- **Crash takeover waits for the lease.** When a worker dies, its job moves to another worker after the lease expires (60 s by default).
- **Embedded database is single-process.** With PGlite, only one SiteSense process can use the data directory, and the worker runs inside the web app. Use PostgreSQL for separate or multiple workers.
- **Audit titles are stored at crawl time.** Wording changes to checks show up only after the next crawl or re-analysis.
- **The REST API has no write endpoints** beyond proposing a crawl.
- **External notifications are webhooks, email (SMTP), Discord and Telegram.** Discord and Telegram are verified only against local mocks; GitHub readings likewise ([developer-growth.md](developer-growth.md)). One post per notification (no digests). Emails are plain text, in English, one per notification (no digests).
- **The systemd units are unverified.** They have not run on a systemd host. The Docker image and compose stack are built and smoke-tested in CI.
- **Windows long paths:** see [install.md](install.md#windows-long-paths).

## Blueprint scope not built

These modules from the blueprint are not implemented. No UI, API or CLI command claims they are:

- LinkPilot, ContentForge and AnswerSense. (RankSense is partial: see [rankings.md](rankings.md).) (KeywordBrain is partial: see [keywords.md](keywords.md).) (CompetitorGraph is partial: see [competitors.md](competitors.md).)
- Social modules other than PublishPilot with Mastodon (TrendScout, social analytics, the other 11 platforms). Mastodon is verified only against a mock ([publish.md](publish.md)).
- ConversionPilot, Bing Webmaster Tools, Google Analytics and the Digital Twin. Search Console is built but verified only against a mock: see [search-console.md](search-console.md).
- SiteSense Heal (website remediation), framework adapters, AI providers, the MCP server and the plugin SDK.

## Continuation point

The suggested order builds on what exists:

1. **Packaging.** Add a Dockerfile and compose file (web + worker + PostgreSQL) and a systemd unit. Add a CI workflow running `pnpm test` and `pnpm typecheck`.
3. **Search Console data in the product.** The integration and sync exist (`gsc.sync`); KeywordBrain and RankSense read the stored rows.
4. **Framework adapters and remediation.** Define typed remediation operations with `mutates: true`, rollback data and verification. They must pass the existing policy gate, where risk ≥ medium requires approval by default.
5. **External notifications.** Add email and webhook delivery for the existing `notifications` table.

For each new module: add a typed operation in `packages/autopilot/src/operations.ts` and tests under `tests/`. Then change the module's state in `apps/web/lib/capabilities.ts` and in this matrix only once it is connected and verified.
