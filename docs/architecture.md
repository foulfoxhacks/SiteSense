# Architecture

SiteSense is a TypeScript modular monolith in a pnpm workspace. The packages are libraries with no process of their own. The apps are processes.

```
packages/
  core             URL normalisation, SSRF-safe fetch, crypto, provenance types, logger, CSV
  policies         autonomy levels, rule evaluation, RBAC and API-key scopes (pure functions)
  crawling         robots.txt, sitemaps, HTML extraction, the crawler
  site-audit       deterministic audit checks over a crawl result
  duplicate-sense  shingles, MinHash/LSH, Jaccard, clusters, PageRank
  content          AnswerSense (deterministic answer readiness) and ContentForge (AI drafts for human review)
  ai               provider-neutral generate(): budgets, call log, provenance (Anthropic adapter in integrations)
  conversion-pilot first-party events: tracking script, collection, goals, funnels, experiment statistics
  database         Drizzle schema, migrations, workspace-scoped repository, job queue, backup
  autopilot        action lifecycle, scoring, operation registry, worker loop
  cli              the `sitesense` command
apps/
  web              Next.js App Router: dashboard, REST API, optional embedded worker
  worker           standalone job worker (PostgreSQL deployments)
  recovery         supervisor: health probes, restarts, circuit breaker, incidents
```

## Data flow of a crawl

1. A person (web, CLI or API) or the Observation Agent's schedule calls `propose()` with the operation `crawl.website`.
2. The policy engine evaluates the action against workspace autonomy, scoped rules, risk caps and budgets. Results:
   - Allowed: the action moves proposed → approved → queued, and a job is enqueued.
   - Needs approval: the action is stored as `awaiting_approval` and a notification is created.
   - Denied or unknown operation: the action is stored with that outcome and never runs.
3. A worker claims the job under a lease. It moves the action to `running` and runs the crawler, saving checkpoints to the action so a retried job resumes. Pages, links and snapshots are stored.
4. `analyzeCrawl` runs the audit and DuplicateSense over the stored crawl. Findings are compared with the previous successful crawl to mark each one new, persisting or resolved.
5. Verification checks the stored result (for example, the page count matches) before the action becomes `succeeded`. On a failure the job retries with backoff and eventually dead-letters. Three consecutive failures of the same operation on the same target withdraw autonomy for it (Growth Memory).

Every lifecycle transition is checked against a fixed transition table and recorded in `action_events`.

## Execution Fabric

The job queue is a set of PostgreSQL tables. Its rules:

- **Claims** take a transaction-scoped advisory lock, then `FOR UPDATE SKIP LOCKED`. This lets concurrency keys ("at most N running jobs per key") hold across workers.
- **Fencing**: `complete`, `fail` and `cancel` succeed only for the worker that holds the lease. A heartbeat that finds the lease lost aborts the work. Handlers write database side effects that must not be repeated through `ctx.fenced` (`withJobLease`): the write runs in a transaction that locks the job row and requires an unexpired lease held by this worker, and renews the lease. A worker that stalled past its lease therefore cannot commit after another worker reclaimed the job. Execution is at least once (a reclaimed job runs again); effects outside the database must be idempotent (webhook delivery ids, idempotency keys).
- **Content Security Policy**: `apps/web/proxy.ts` makes a 16-byte random nonce per page request and puts the policy (`apps/web/lib/csp.ts`) on both the request, where Next.js reads it to tag its scripts, and the response. All pages render per request, which nonces need.
- **Rate quotas**: a job can carry a rate key with "at most N starts per period". Each claim of such a job is recorded in `job_claims`, and the claim query skips jobs whose key is out of quota, all under the same claim lock, so the quota holds across workers. Retries count. Webhook deliveries allow 60 attempts per minute per webhook, email 20 per minute per SMTP connection. Records older than a day are pruned.
- **Idempotency keys** make enqueuing safe to repeat. AutoPilot uses one job per action (`action:<id>`) and one concurrency key per target.
- **Cancellation**: queued jobs stop at once. Running jobs get a cancel request, which the worker honours at its next heartbeat.
- **Reaping**: a job whose lease expires on its final attempt is dead-lettered, and its action is marked failed.
- **Workers** register and heartbeat in `workers`. One worker holds the `autopilot.scheduler` lease and runs the Observation Agent.

## Integrations

`@sitesense/integrations` defines one contract, `IntegrationProvider`: validate, connect, list, health, setEnabled and revoke.

- **Registry:** `registry.ts` lists every provider. Connectable ones are full implementations. The rest are `planned` entries that say what building them needs, and Settings → Integrations is generated from this list.
- **Lifecycle:** the web app changes integrations only through `lifecycle.ts`. It rejects planned providers, stores health results in `integration_health` and writes `integration.*` audit events.
- **Storage:** each provider chooses its own.
  - Single-credential providers use the `integrations` table, with the credential AES-256-GCM encrypted and settings in `config`.
  - Webhooks keep their own `webhooks` and `webhook_deliveries` tables.
  - Email (SMTP) connections use the generic store; each email is a row in `email_deliveries`.
- **Notification delivery:** `notify()` records a notification and `emitEvent()` queues one fabric job per subscribed webhook (`webhook.deliver`) and per subscribed SMTP connection (`email.deliver`). The SMTP client in `@sitesense/core` (`smtp.ts`) is built on `node:net`/`node:tls`, with no dependency.
- **Health:** results are based on evidence, such as recorded delivery results, and are never assumed.

## Storage

Rate limits (sign-in, API keys, invalid keys) are fixed windows in the `rate_limits` table: one atomic upsert per hit, keyed by a SHA-256 of the limit name, so every web process shares them. Expired rows are pruned now and then.

PostgreSQL, through Drizzle. Every repository function takes a workspace ID and filters on it, and tests check that one workspace cannot read or change another's rows. The job queue lives in the same database, so no Redis is needed. With PGlite the same SQL runs in-process.

Migrations live in `packages/database/migrations` and are generated by `scripts/generate-migration.ts`. They are also embedded as `migrations.generated.ts` so bundlers can ship them.

## Recovery

The supervisor never touches the database, so it keeps working while the database is down. It:

- probes each child's health URL;
- treats a non-zero exit or repeated probe failures as an incident;
- restarts with exponential backoff, within a restart budget per time window;
- after the budget is spent, opens a circuit breaker that half-opens after a cooldown.

Incidents are resolved only after a successful health probe.
