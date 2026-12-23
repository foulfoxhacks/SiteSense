# Current state

Last updated: 2026-12-23, branch `dev/adp`. This file describes only what works and has been checked. For per-feature status see [IMPLEMENTATION_MATRIX.md](IMPLEMENTATION_MATRIX.md).

## Health

| Check | Result | Where |
|---|---|---|
| Unit + integration tests, PGlite | 64/64 pass | `pnpm test` |
| Same suite, real PostgreSQL 17.12 | 64/64 pass | `SITESENSE_TEST_PG_URL=... pnpm test` (see [TEST_HISTORY.md](TEST_HISTORY.md)) |
| Typecheck | clean | `pnpm typecheck` |
| Web production build | succeeds | `pnpm --filter @sitesense/web build` |
| Multi-worker end to end on PostgreSQL | passed | `scripts/e2e-multiworker.ts` with two `apps/worker` processes |
| Worker crash recovery on PostgreSQL | passed | worker killed mid-crawl, job reclaimed after the lease expired, action succeeded on attempt 2 |

## What works

- **Crawling**: robots.txt, sitemaps, redirect chains, budgets, rate limits, retries, checkpoint/resume, conditional requests, SSRF checks on every hop. HTML only.
- **Technical audit**: about 45 checks with evidence; new/persisting/resolved tracking.
- **DuplicateSense**: exact and near duplicates, clusters, page power.
- **AutoPilot**: policy gate, lifecycle with events, verification, Growth Memory, scheduled recrawls. The only operations are crawl and re-analyse; it changes no website.
- **Execution Fabric** (new in this cycle):
  - Durable queue with leases, priorities, backoff and dead-lettering.
  - Every completion is fenced on the lease holder.
  - Idempotency keys; one job per AutoPilot action.
  - Concurrency keys: one action per target at a time, across all workers.
  - Cooperative cancellation of running jobs.
  - Reaping of jobs that crash on their final attempt.
  - Worker registry with running/stopped/lost states.
  - A named lease, so exactly one worker runs the scheduler.
- **Platform**: auth, four roles, workspaces, scoped API keys, audit log, REST API + OpenAPI, CSV/JSON exports, logical backup/restore, recovery supervisor, web dashboard, CLI.

## What does not exist yet

Everything listed as `not started` in the implementation matrix. In short: JavaScript rendering, all search/keyword/competitor/backlink intelligence, content, social, developer/community growth, conversion, analytics integrations, remediation, framework adapters, AI providers, MCP, plugin SDK, Digital Twin, experiments, external notifications, Docker/systemd packaging.
