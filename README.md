# SiteSense

Self-hosted website crawling, technical SEO auditing, duplicate-content analysis and policy-bounded automation. TypeScript modular monolith, AGPL-3.0.

This is an early build of the larger SiteSense blueprint. It does a narrow set of things end to end, with tests. Everything else in the blueprint is listed as not built in [docs/capability-matrix.md](docs/capability-matrix.md) and in the app's Capabilities page. No screen shows data that was not collected.

## What works

- **Scout crawler**: follows robots.txt (RFC 9309) and reads sitemaps and sitemap indexes. Normalizes URLs, tracks redirect chains and respects budgets and per-host rate limits. Retries failed requests, resumes from checkpoints, sends conditional requests and re-checks every hop against SSRF.
- **Technical audit**: about 65 deterministic checks, each with evidence. Findings are tracked as new, persisting or resolved across crawls.
- **DuplicateSense**: exact and near duplicates (MinHash/LSH, verified with Jaccard), with boilerplate removed first. Also reports clusters and internal page power (PageRank).
- **AutoPilot**:
  - Autonomy levels, scoped policy rules, risk caps, budgets and approvals.
  - A persisted action lifecycle with an event history, verification and bounded retries.
  - Growth Memory: repeated failures withdraw autonomy.
  - Scheduled recrawls.
  - The only operations are crawls (your websites and competitors), re-analysis and Search Console syncs. Nothing changes your website.
- **CompetitorGraph**: polite crawls of competitor sites, with their page inventory, shared topics and links to your site observed in those crawls ([docs/competitors.md](docs/competitors.md)).
- **Google Search Console** (built, verified only against a local mock; it needs a Google OAuth client you create): OAuth connection and a sync of clicks, impressions, CTR and position ([docs/search-console.md](docs/search-console.md)).
- **JavaScript rendering** (optional, per website): headless Chromium through Playwright, with every browser request going through the crawler's address checks ([docs/rendering.md](docs/rendering.md)).
- **RankSense**: Google positions from the same Search Console data (no search result scraping), with week-over-week drops and gains and drop notifications to webhooks and email ([docs/rankings.md](docs/rankings.md)).
- **KeywordBrain**: queries and pages from the synced Search Console data, with period comparison, striking-distance queries and pages competing for the same query. Nothing is estimated ([docs/keywords.md](docs/keywords.md)).
- **Platform**:
  - Accounts, workspaces and owner/admin/editor/viewer roles.
  - Hashed sessions and API keys, plus an audit log.
  - A REST API with an OpenAPI document, and CSV/JSON exports.
- **Reliability**:
  - A durable PostgreSQL job queue with leases, crash reclaim and dead-lettering.
  - A recovery supervisor that restarts failed processes behind a circuit breaker.
  - Logical backup and restore.
- **Interfaces**: a web dashboard (Next.js) and the `sitesense` CLI.

## Quick start

Requires Node.js 22 or newer and pnpm. No Docker or database server is needed: by default SiteSense uses an embedded PostgreSQL (PGlite) in `./.sitesense-data`.

```sh
pnpm install
pnpm sitesense init            # creates the secret key, database, first admin and workspace
pnpm --filter @sitesense/web build
pnpm sitesense start           # supervisor + web app on http://localhost:3000
```

Then sign in and add a website, or crawl from the terminal:

```sh
pnpm sitesense crawl https://example.com --max-pages 200
pnpm sitesense audit
pnpm sitesense reports export --type findings --format csv --out findings.csv
```

`pnpm sitesense help` lists every command. See [docs/install.md](docs/install.md) for PostgreSQL, production and the Windows long-path workaround.

## Documentation

- [Install and operate](docs/install.md)
- [Configuration](docs/configuration.md)
- [Architecture](docs/architecture.md)
- [Security model and agent policy](docs/security.md)
- [API](docs/api.md)
- [Capability matrix](docs/capability-matrix.md)
- [Known limitations and continuation point](docs/known-limitations.md)
- [Development memory: state, roadmap, handoff](docs/autonomous-development/SESSION_HANDOFF.md)

## Development

```sh
pnpm test          # vitest: unit + integration (fixture site on 127.0.0.1, embedded database)
pnpm typecheck     # tsc over all packages
pnpm --filter @sitesense/web dev
```

## Licence

AGPL-3.0-only.
