# Completed work

Newest first. Each entry gives the commit, what changed and how it was verified.

## Cycle 34 (2026-12-23): sign-in on Better Auth (user request)

- **`packages/auth`**: Better Auth 1.7.32 (`createAuth`, `authConfigFromEnv`, `handleAuthRequest` with SiteSense's database rate limits and client-address rule, SMTP mailer for reset and verification links). Route `/api/auth/[...all]`.
- **Methods**: email and password (scrypt hashes from before kept), passkeys (`@better-auth/passkey`, UV required), TOTP two-factor with backup codes, Google and GitHub for existing users with a confirmed matching email, Turnstile on password sign-in and email requests. No self-registration.
- **Database**: migration 0019 (new auth tables, password hashes moved to `auth_accounts`, emails lowercased, old `sessions` dropped). Backups include accounts, passkeys and two-factor; sessions and verification tokens excluded.
- **Web**: new sign-in page (only configured methods), forgot/reset password pages, Account security (passkeys, two-factor, linked accounts, password, sessions), Settings → Members (add with role, confirm email or send invitation, remove). CSP adds Turnstile only on the sign-in pages when configured.
- **CLI**: `users add|disable|enable`, `secrets auth-secret`, `secrets rotate --write-env` pins the sign-in secret, `doctor` reports the sign-in configuration.
- **Neon readiness**: `sslmode=require` → verified TLS, `channel_binding` → SCRAM-SHA-256-PLUS (`pgPoolConfig`); runbook in docs/authentication.md.
- **CI**: run 51473564891 (commit 77da2ad), all seven jobs green (the first push, run 51473043803, failed typecheck on a test-only narrowing error, fixed in 77da2ad).
- **Tests**: `tests/auth.test.ts` (35), `tests/users-cli.test.ts` (2), `tests/pg-tls.test.ts` (3), CSP test, rewritten session tests in `tests/database.test.ts` and `apps/web/test/login.test.ts` (TEST_HISTORY explains each). Browser check of the built app with Cloudflare's test keys.

## Cycle 33 (2026-12-23): Docker image on Node.js 26, re-enable plugins from the app (Phase E2)

- **Docker image on Node.js 26** (`node:26-bookworm-slim`, both stages): isolated plugins get Node.js's own network denial in the image without `allowWeakNetworkIsolation`. Node.js 25+ no longer bundles corepack, so pnpm 11.23.0 is installed with npm. Before switching, the whole suite was run locally on Node.js 26.13.1 against PostgreSQL 17: 434 passed, 7 skipped.
- **`scripts/plugin-smoke.ts`**, run in CI inside the default image as the unprivileged user: permission model present with native network denial; a process with the isolated-plugin flags gets `ERR_ACCESS_DENIED` connecting to a local TCP listener (zero connections reach it), reading outside its folder and writing; the example plugin runs isolated on a real crawl through AutoPilot and a worker, and its finding is stored. Locally: passes on Node.js 26.13; on 24.22 it fails as it should (no native network denial, plugin refused) and passes with `--allow-weak`.
- **Re-enable across processes**: new table `plugin_enable_requests` (migration 0018; excluded from backups). Health & recovery > Plugins has **Re-enable in all processes** for disabled plugins (`integration.manage`, audited `plugin.reenable`); the web process applies it at once, other processes poll every 10 s from the newest request that existed when they started and apply each request once. Request times are stored truncated to milliseconds: a mutation without this re-applied the same request after the plugin failed again (caught on PostgreSQL; PGlite's clock has millisecond resolution, so it is not observable there).
- **Tests**: a re-enable test in `tests/plugins.test.ts` (request before start ignored; request re-enables; the next failure disables again and the same request is not re-applied).
- **CI**: run 51462120599 (commit e7fa53f), all seven jobs green; both images built on Node.js 26.15.1; the plugin smoke passed 11/11 inside the default image, the compose stack and the rendering image passed on Node.js 26.

## Cycle 32 (2026-12-23): plugin decisions and health in the app and API, signing CLI, worker end to end (Phase E2)

- **Persisted status**: new table `plugin_status` (migration 0017; excluded from backups as runtime state) with one row per process and plugin: mode (trusted, isolated, refused), decision and reason, integrity, capabilities, checks, and isolated-plugin health. `reportPluginStatus` replaces a process's rows in one transaction and prunes rows older than a week. `startPluginStatusReporting` (`@sitesense/autopilot`) writes at start and at most once a second after a health change (`onPluginHealthChange` in `@sitesense/plugins`); workers clear their rows on graceful stop; the web process reports as `web-<host>-<pid>`.
- **App**: Health & recovery shows a Plugins panel to administrators only (process, mode, health counters, disabled reason, decision, Node.js network mode of this web process). **API**: `GET /api/v1/plugins` with `integration.manage` (instance-wide), without server paths; in openapi.json and docs/api.md.
- **CLI**: `sitesense plugins keygen --out <file>` (mode 600, refuses to overwrite, private key never printed), `sign <dir> --key <file>`, `verify <dir>` (policy's trusted keys; exit 1 unless signed), `hash <dir>`, `list [--json]`.
- **Tests**: `tests/plugins-cli.test.ts` (2: keygen/sign/verify/hash/list then a changed file refused; invalid policy refused), a reporting test in `tests/plugins.test.ts`, a `/plugins` test in `apps/web/test/api.test.ts` (scope, path stripping, replacement; also in the per-endpoint scope test), and a worker-process test in `tests/fabric-processes.test.ts` (PostgreSQL: the example plugin isolated in a worker, a real crawl via AutoPilot, its finding stored with the built-in ones, decision and health reported, rows removed on graceful stop on Linux).
- **CI for cycle 31**: run 51456768605, all seven jobs green; the escape tests passed on Linux with Node.js 22.24, 24.24 and 26.15.
- **CI for cycle 32**: run 51459136058 (commit cdfbd4c), all seven jobs green; the worker-process plugin test ran on PostgreSQL 16 and 17 on Linux, where the graceful-stop cleanup is asserted too.

## Cycle 31 (2026-12-23): plugin isolation (Phase E2)

- **Untrusted by default, isolated.** `@sitesense/plugins` now decides per plugin folder: trusted (in-process, the cycle 26 behaviour, only when the policy marks it trusted and pins its hash or it is signed by a trusted key), isolated, or refused, and records the decision with its reason (log and `listLoadedPlugins()`). New files: `policy.ts` (policy file `SITESENSE_PLUGIN_POLICY`, manifest `sitesense-plugin.json`, capabilities), `integrity.ts` (file hashes, ed25519 sign/verify, key ids), `isolated.ts` (child process host, limits, health, `net.fetch` proxy, behavioural support probe), `runner-source.ts` (the child's runner), `protocol.ts` (message and finding validation).
- **Isolated runner**: `node --permission --allow-fs-read=<plugin folder> --max-old-space-size --disable-proto=delete --no-addons`, empty environment, NDJSON over stdin/stdout; module hooks refuse non-allow-listed built-ins and modules outside the folder; dangerous globals removed; console capped. Host kills on time, output (4 MB line, 16 MB per run, 4 MB stderr), 2,000 messages, Linux RSS; auto-disable after `maxConsecutiveFailures`; files re-verified before every process start.
- **Capabilities**: `crawl.read` (Set-Cookie stripped), `findings.emit`, `net.fetch` (host-performed GET, allow-listed origins from manifest ∩ policy, SSRF checks unless `privateNetwork`, no redirects, 1 MB, 20 per run / 60 per minute). Providers and adapters remain trusted-only.
- **Audit integration**: `registerAsyncAuditCheck` and `runAuditAsync` in `@sitesense/site-audit`; crawl analysis, Digital Twin previews and remediation verification (`pageAuditAsync`) now use the asynchronous audit. The synchronous `runAudit` is unchanged.
- **Example plugin** has a manifest and runs isolated; `tests/plugins.test.ts` loads the old SDK tests as trusted with pinned hashes (assertions unchanged) and adds two tests (isolated example on a real crawl; refused when unsigned under the default policy).
- **Independent verification**: new `tests/plugin-isolation.test.ts` (44 tests; 42 apply per platform and Node.js version) with malicious fixture plugins; see TEST_HISTORY and SECURITY_REVIEW S-32. **Defects found and fixed**: Node.js 24 misreports network permission (`process.permission.has("net")` is false without enforcement), so detection is now behavioural; the permission model does not restrict signals (a fixture plugin killed the test runner when the mitigation was removed), so the runner removes `process.kill`; Windows libuv injects 11 environment variables into an "empty" environment, now deleted by the runner. Found on the way: `pnpm test` on this machine runs Vitest with Node.js 24.22 (nvm), not the Node.js 26 on PATH.
- **CI**: new job `plugin isolation escape tests` on Node.js 24 and 26 (Linux); the main job runs the same tests on Node.js 22.
- Docs: docs/plugins.md rewritten (policy, manifest, capabilities, signing, health, what isolation covers and does not, Node.js versions), configuration.md (`SITESENSE_PLUGIN_POLICY`), security.md, capability matrix (app and docs).

## Cycle 30 (2026-12-23): MCP from separate processes, email from a worker process (Phase E1 complete)

- **MCP with an external client process**: `scripts/e2e-mcp.ts` is a separate process using the official `@modelcontextprotocol/client` 2.6.0. It seeds its own workspace, website and API keys in PostgreSQL, then drives a **running** `next start` server over Streamable HTTP (real network requests to `/api/mcp`) and `sitesense mcp` over stdio as a child process. 20 checks: refusals without a key, with a wrong key and from a foreign Origin (401 with `www-authenticate: Bearer`); server name and protocol 2025-11-25; exactly the nine tools and none that approves, applies, rolls back, publishes or deletes; read tools return only this workspace's data; a key without `crawl.run` cannot start a crawl; revocation refuses the next request on an already open connection; `crawl_start` with the right scope creates a queued AutoPilot action and nothing more; every call audited with its transport (`http`/`stdio`, ok/denied). Ran locally against the production build on embedded PostgreSQL 17.12 (all 20 passed; the first run had a mistake in the script's own check, an options object passed as a number) and as a new step in the PostgreSQL CI jobs.
- **Email from a worker process**: new test in `tests/fabric-processes.test.ts`: a notification written to PostgreSQL is delivered by a separate worker process (real `runWorker`) over STARTTLS with sign-in to the local SMTP sink, trusting the sink's test certificate only through `NODE_EXTRA_CA_CERTS`, with the SMTP password decrypted by that process. Exactly one message, STARTTLS before AUTH, delivery row `succeeded` with reply 250 and matching `X-SiteSense-Delivery`. The existing 17 email tests are unchanged.
- **INTEGRATION_STATUS.md**: SMTP is recorded as locally tested, not externally verified, with the exact list of what the user must supply for a real check (server, mode and port, credentials or app password, a From domain with SPF/DKIM, a recipient they control, and their go-ahead for one test message). MCP section updated with the cross-process results.
- No real email was sent; no MCP client configuration of the user's was touched.

## Cycle 29 (2026-12-23): Docker rendering image and systemd units (Phase E1)

- **Docker image with JavaScript rendering, in CI**: new job `container-rendering` builds the image with `--build-arg SITESENSE_RENDERING=1` and runs `scripts/render-smoke.ts` in it as the image's unprivileged user. The script serves a page on 127.0.0.1 whose title and one link exist only after its script runs, and crawls it through `crawl.website` (website with rendering on, AutoPilot, queue, worker) on a throwaway in-memory database; it passes only if the title comes from the script and the script-only page was crawled. The existing `container` job gained a step running the same script with `--expect-unavailable` in the default image (rendering reports unavailable, the crawl still succeeds unrendered). Docker is not installed on the development machine, so this is verified in CI only. Locally the script passed with Chromium 161.0.8219.4 and with an empty browser folder, and fails (exit 1) when rendering is expected but missing.
- **systemd units checked** with `systemd-analyze verify` and `systemd-analyze security` (systemd 255, Ubuntu 24.04 under WSL locally, and the new CI job `systemd units`), through `infrastructure/systemd/verify.sh` (copies in a temp folder; nothing installed or started; any verify output counts as a failure; exposure must stay at or below 4.5). A unit with a misspelt key fails the script (checked). The script itself landed in commit 14bb3b4 (staged early by mistake).
- **Defects found and fixed in the units**:
  - `sitesense-worker@.service` set `WORKER_HEALTH_PORT=946%i`, so instance 10 and above got ports like 94610; the worker then crashed with `RangeError [ERR_SOCKET_BAD_PORT]` after connecting to the database and systemd restarted it every 5 s. The worker now validates the port first and exits 2 with a clear message; the unit documents instances 1 to 9 and a drop-in for others. New `tests/worker-entry.test.ts` (6) runs `apps/worker` as a child process with bad ports and the embedded database.
  - `ExecStart=/usr/bin/node` failed on hosts with the official Node.js binaries in `/usr/local/bin` (`Command /usr/bin/node is not executable`). Now the bare name `node`, which systemd (239+) looks up in `/usr/local/bin` and `/usr/bin`.
  - Hardening: exposure score 6.1 MEDIUM → 3.1 OK (no capabilities, kernel logs/clock/hostname protected, realtime and foreign address families refused, native system calls only, `UMask=0027`). `MemoryDenyWriteExecute` is left out on purpose (V8 JIT). These options are checked by systemd-analyze only; the units have still not been started on a host.
- `scripts/**/*.ts` are now included in `pnpm typecheck` (all existing scripts were already clean).
- Docs: docs/install.md (systemd status, both Docker variants in CI), infrastructure/systemd/README.md, Dockerfile and compose status comments.

## Cycle 28 (2026-12-23): worker processes under contention and hard termination (Phase E1)

- **New `tests/fabric-processes.test.ts`** (3 tests, PostgreSQL only) with **separate worker processes** (`tests/fixtures/fabric-worker.ts`: the production `runWorker` loop plus test job types that record their side effects in a table, times from the database server's clock):
  - **Contention**: 4 worker processes; 230 jobs, each enqueued by 4 connection pools at once with the same idempotency key (230 jobs created, not 920), 40 of them in four concurrency groups with limit 1 and 20 in a group with limit 2. Every job ran once (attempts 1), committed its side effect exactly once, and its stored result names the committing worker; work spread over at least 3 processes; limit-1 groups never overlapped and the limit-2 group never exceeded 2; exactly one process held the scheduler lease; all four registered as running.
  - **Hard termination**: a worker is killed with SIGKILL (TerminateProcess on Windows) while it holds a job and heartbeats. The dead worker still holds the lease; once it expires another process reclaims the job (attempt 2), which commits exactly once; 30 jobs queued behind it all commit exactly once; nothing is left unfinished.
  - **Stalled worker**: two workers block their event loop past the lease (no heartbeats). Two healthy processes reclaim the jobs and hold them; then the stalled workers resume. The fenced write is refused (`job.lease-lost`), the plain completion is refused (`job.result-discarded`), the stalled workers record no failure or retry, and the jobs finish with the healthy workers' results and a single side effect.
- **New fenced-write primitive**: `withJobLease(db, jobId, workerId, leaseMs, fn)` in `@sitesense/database` and `ctx.fenced(fn)` for job handlers: `fn` runs in a transaction that locks the job row and requires an unexpired lease held by this worker; the lease is renewed in the same transaction; otherwise nothing runs, `LeaseLostError` is thrown and the job ends as lease-lost without this worker recording a retry. Unit test in `tests/fabric.test.ts` on both drivers (holder, intruder, failing `fn` rolled back, expired lease, after reclaim, after completion).
- **Mutation checks**, each caught: fence check in `withJobLease` removed; completion fenced on status only (not on the holder; caught only after the stalled-worker test was changed to resume while the new holder still runs, the first version let the healthy worker finish first); concurrency limit ignored in claims; claim advisory lock and row lock both removed.
- **Test flaw found and fixed**: the first version timed handlers with JavaScript clocks; on Windows separate processes' clocks can disagree by milliseconds, which once showed a false overlap in a limit-1 group (not reproducible in 23 later runs). Times now come from `clock_timestamp()` on the database server.
- Docs: architecture.md (fenced writes, at-least-once execution), known-limitations.md.

## Cycle 27 (2026-12-23): PostgreSQL production verification (Phase E1)

- **New `tests/pg-verification.test.ts`** (21 tests; 20 on both drivers, 1 PostgreSQL-only), run against embedded PostgreSQL 17.12 locally and PostgreSQL 16 and 17 in CI:
  - **Upgrades from every earlier schema version** (0000 to 0015, one test each): migrate to that version, insert what `bootstrap()` of that era wrote (budgets and default rules as they were then) plus a website, crawl, job, integration and audit row using only columns that exist since 0000, then migrate to the latest. Checked: the resulting columns, indexes and constraints are identical to a fresh install; the old rows are read back with today's code (sign-in with the old password hash, website settings, crawl, job); the upgraded workspace has the same budget kinds/limits and default policy rules as a workspace created today (the data migrations 0009, 0010, 0012, 0014 and 0016); new rows can be written.
  - **Migration transactions**: a migration that fails after two successful statements leaves no table and no ledger entry; earlier migrations stay applied.
  - **Concurrent migrations** (PostgreSQL only): six connection pools migrate one empty database at once; each migration is applied exactly once and the schema equals a fresh install.
  - **Backup and restore integrity**: a database with real data (an AutoPilot crawl of the fixture site through the queue, API key, webhook with an encrypted secret, a Unicode notification, a changed budget) is backed up and restored into a new database; every one of the 48 backed-up tables has the same row count and the same MD5 over its rows' canonical JSON. Sign-in, findings and budgets work on the copy, and a backup of the restored copy restores to the same state again. A forced restore from a damaged file (bad row 80 % through), a truncated gzip, a file naming a table outside the backup set, or a file from another schema version is refused and leaves the target byte-for-byte unchanged (same fingerprint).
- **Defect found and fixed: concurrent migrations failed.** With the old `migrate()`, five of six connections migrating an empty PostgreSQL 17.12 database at once failed on `CREATE TABLE IF NOT EXISTS _sitesense_migrations` (two sessions pass the existence check, one fails on the catalog's unique index), and two processes could both apply the same migration. This happens when web replicas, a worker with `SITESENSE_AUTO_MIGRATE=1` or `sitesense init` start together. `migrate()` now takes a transaction-scoped advisory lock (`MIGRATION_LOCK`) for the ledger and for each migration and re-checks the ledger under the lock (TD-26). Mutation checks: removing the re-check or the per-migration lock makes the concurrency test fail.
- **Migration errors** now say which migration failed and why (`Migration 0017_x.sql failed and was rolled back: <reason>`) instead of the driver's `Failed query: ...`.
- `migrate()` and `pendingMigrations()` take an optional migration list (tests only); `MIGRATIONS` is exported.

## Cycle 26 (2026-12-23): MCP server and plugin SDK (Phase D item 22)

- **`@sitesense/mcp`** (official SDK v2, TD-25): `createSiteSenseMcpServer` with nine tools: websites, crawls, findings, keywords, rankings, conversions and remediations (read), `crawl_start` (AutoPilot `propose`) and `remediation_propose` (`proposeRemediation`; approval stays with people). The key's scope is checked per call with `principalHas`. Each call writes an `mcp.tool` audit row (ok, denied or error, and the transport). Internal error details stay in the audit log.
- **Transports**: Streamable HTTP at `/api/mcp` (stateless; Bearer API key through the REST API's `authenticateBearer`, which was extracted from `authorize` with the same rate limits; Origin check; 1 MB body cap after reading). stdio via `sitesense mcp` with `SITESENSE_API_KEY`.
- **`@sitesense/plugins`**: `definePlugin`, `loadPlugins`/`ensurePluginsLoaded` (`SITESENSE_PLUGIN_DIR`; web, worker, CLI mcp), `registerCheck`/`registerProvider`/`registerAdapter`, per-plugin errors, undo of a failed setup, `unloadPlugins`. `@sitesense/site-audit` gained `registerAuditCheck` (ids `plugin.<name>.<check>`, failures recorded and skipped).
- **Example plugin** `examples/plugins/placeholder-text` (placeholder titles and headings).
- **Bugs found in the live check and fixed**: (1) the plugin `import()` was rewritten by the Next.js bundler ("expression is too dynamic"), fixed with bundler-ignore hints; (2) registries were module-level arrays, which separate route bundles would not share, so they moved to `globalThis`.
- **Docs**: docs/mcp.md, docs/plugins.md, configuration, api, security; capability matrix (MCP server working, Plugin SDK partial), TD-25, S-28, KNOWN_ISSUES 32.

## Cycle 25 (2026-12-23): Digital Twin previews (Phase D item 21)

- **`@sitesense/adapters` twin.ts**: `copyToTwin` (into `<data dir>/twins`; skips links, dot files, node_modules and build folders; capped at 20,000 files / 200 MB), `removeTwin` (only inside the twins folder), `sweepTwins` (leftovers, at worker start), preview servers on 127.0.0.1 with a cap (`SITESENSE_PREVIEW_MAX`, default 3) and time limit (`SITESENSE_PREVIEW_TTL_MINUTES`, default 30) after which the copy is deleted; `confinedFetch` so a preview crawl never requests another host.
- **`packages/autopilot/src/twin.ts`**: `requestPreview` (project.write; not for WordPress or applied changes) and the `remediation.preview` job: copy, stale check, crawl and audit, apply the plan to the copy, crawl and audit again, store the diff on the remediation. Next.js: source-level page metadata before and after, no build.
- **verify.ts**: "revealed" now covers pages the audit could not check before (blocked by robots.txt, not reached, not HTML, noindex). Found in the browser check: unblocking robots.txt listed long-standing problems as new.
- **UI**: "Preview on a copy" panel on the change page (resolved, new and revealed findings; link to the copy while it is open).
- **Docs**: docs/previews.md; capability matrix (Digital Twin previews split from ViralLab), TD-24, S-27, KNOWN_ISSUES 31.

## Cycle 24 (2026-12-23): remediation with rollback and verification (Phase D item 20)

- **Migration 0016**: `site_connections` (one per website: adapter kind, folder or WordPress connection, live verification), `remediations` (ops, edits with full before/after, refusals, notes, fingerprint, decision, snapshot, verification), `remediation_approvals` (person or policy, bound to a fingerprint); all in backups. Budget kind `remediations` (0 by default, backfilled for existing workspaces).
- **Permission `remediation.approve`** (owners and admins); never held by API keys or agents.
- **`packages/database/src/remediation.ts`**: conditional transitions with audit rows; `approveRemediationRecord` (approval of an exact fingerprint); `claimRemediationForApply`, the gate under a row lock (plan re-hashed, approval of that fingerprint by a current owner/admin or an existing allow rule).
- **`packages/autopilot/src/remediation.ts`**: site connections (allowed roots re-checked on every open), `proposeRemediation` (policy: deny, wait for a person, or an explicit allow rule), approve, reject, cancel (also while running), manual rollback; the `remediation.apply` job (budget, conflict check, snapshot, all-or-nothing write, read back, verification, automatic rollback, crash resume) and `remediation.rollback`; reaper settles abandoned jobs.
- **`@sitesense/adapters`**: `verify.ts` (per-operation checks, crawler-equivalent page fetch, page audit and before/after diff with "revealed" findings) and `static-server.ts` (127.0.0.1, GET/HEAD, confined, sandbox CSP; also for previews). `planFingerprint` now hashes canonical JSON.
- **UI**: Remediation queue (`/app/remediation`) with site connections, suggestions from the latest audit, propose form, queue and history; change page (`/app/remediation/[id]`) with line diff, approve/reject, cancel, rollback, verification, approvals and history. **API**: `GET/POST /api/v1/remediations`, `GET /api/v1/remediations/{id}` (no approve endpoint).
- **Bugs found and fixed**: the fingerprint changed after a PostgreSQL round trip (jsonb reorders object keys), so every approval of an op with keys out of jsonb order was refused; fixed with canonical JSON. Making a noindex page indexable was treated as a regression because the audit had skipped that page before; such findings are now reported as revealed. Duplicate element ids in suggestion forms; diff listed additions before removals.
- **Docs**: docs/remediation.md; capability matrix, TD-23, S-26, KNOWN_ISSUES 30.

## Cycle 23 (2026-12-23): framework adapters (Phase D item 19)

- **New package `@sitesense/adapters`** (depends on core, crawling, cheerio and the TypeScript compiler, all already in the lockfile).
  - `ops.ts`: nine typed patch operations with strict validation (paths, URLs, robots directives, JSON-LD shape, size limits). No generic write.
  - `contract.ts`: the `SiteAdapter` contract (detect, readPage, plan, read, write); edits with exact before/after content; `planFingerprint`; all-or-nothing `applyEdits` (pre-check every target, revert written edits on a failed write); `inverse` and `readBack`.
  - `fs-safe.ts`: `ConfinedFs`: relative paths only, no `..`, drive letters or streams, no symbolic links or junctions anywhere on a path, real-path check, atomic writes.
  - `html-edit.ts`: minimal-diff HTML edits from parse5 source offsets (title, meta, canonical, robots, JSON-LD, alt, links); values escaped; JSON-LD safe inside `<script>`.
  - Adapters: **static HTML**, **Next.js** (TypeScript AST; plain metadata strings and static robots/sitemap files only, everything else refused with a reason) and **WordPress** (REST API, Application Password; Yoast/Rank Math meta when exposed over REST, alt text and links in content).
  - `mapping.ts`: 21 audit checks mapped to remediations, with values filled in from the evidence where they follow from it.
  - `registry.ts`: adapter factories (plugins can add more) and the allowed-roots rule for local folders (`SITESENSE_ADAPTER_ROOTS`, default `<data dir>/sites`).
- **WordPress integration provider** (`packages/integrations/src/providers/wordpress.ts`, new category Websites): encrypted Application Password, health check that only reads, revoke.
- **Fixtures**: `tests/fixtures/projects/static-site` and `nextjs-app` (copied to a temporary folder before any write), `tests/fixtures/wordpress-mock.ts` (REST API and public pages).
- **Docs**: docs/adapters.md; capability matrix, TD-22, S-25, KNOWN_ISSUES 29, INTEGRATION_STATUS.
- **Verified**: see TEST_HISTORY. Nothing was written outside temporary folders; no real WordPress site was contacted.

## Cycle 22 (2026-12-23): PublishPilot and Mastodon (Phase C item 16, partial)

- **Permission `post.publish`** (owners and admins; never API keys or agents).
- **Migration 0015**: `social_posts` and `social_post_approvals`, both in backups.
- **`packages/database/src/publish.ts`**: conditional transitions with audit rows in the same transaction; `claimPostForPublishing` (the approval gate under a row lock); `finishPublishing`.
- **`packages/autopilot/src/publish.ts`**:
  - `createPost`, `editPost`, `submitPost`, `rejectPost`, `approvePost` (approval record plus a scheduled `social.publish` job) and `cancelPost`;
  - `publishPost` job handler: `publish_posts` budget, per-connection rate, retries, and the 401 handling.
- **Mastodon provider** (`packages/integrations/src/providers/mastodon.ts`): SSRF-checked, no redirects, encrypted token, health that never posts, instance character limit, `Idempotency-Key`.
- **Pages**: PublishPilot (`/app/publish`) and the post page (`/app/publish/[id]`), with compose, review, schedule, cancel, approvals and history.
- **Script**: `scripts/mastodon-mock-server.ts`.
- **Docs**: docs/publish.md, plus updates to the capability matrix, known limitations, INTEGRATION_STATUS, TD-21, S-24 and KNOWN_ISSUES 28.
- **Verified**: see TEST_HISTORY. Only against a local mock; nothing was posted anywhere real.

## Cycle 21 (2026-12-23): developer and community growth (Phase C item 17)

- **GitHub provider** (`packages/integrations/src/providers/github.ts`). Fine-grained or classic token, encrypted; up to 10 repositories.
  - Health: `GET /rate_limit` (free) plus one GET per repository.
  - `X-GitHub-Api-Version: 2026-03-10`; `redirect: "error"`.
  - Rate limits: 429, or a 403 with remaining 0, `retry-after` or a rate-limit message, become a retry no earlier than the documented wait.
- **`github.collect` operation** (`packages/autopilot/src/github-ops.ts`).
  - 4 requests per repository, charged to `api_calls`; resumable per repository.
  - Scheduled every 20 hours per connection by `tick`, allowed by a default read-only policy rule (added to existing workspaces by migration 0014).
  - A 401 marks the connection as failing.
- **Discord and Telegram providers** (`packages/integrations/src/providers/chat.ts`).
  - Discord webhook URL (strict host and path check) or Telegram bot token and chat, encrypted.
  - Health checks never post.
  - `chat.deliver` jobs (`packages/autopilot/src/chat.ts`) queued by `emitEvent` for subscribed connections, at 20 a minute per connection.
  - Plain text, mentions off, cut to 2,000 or 4,096 characters.
  - A 429 is retried after the service's `retry_after`: `failJob` now takes a minimum delay, capped at 1 hour.
  - A rejected credential (4xx) is not retried and marks the connection as failing; 20 final failures switch it off.
- **Migration 0014**: `github_repo_snapshots` and `chat_deliveries`, both in backups, plus the policy rule.
- **Pages**: Developer growth (`/app/developer`, under Growth) and Settings → Discord and Telegram (`/app/settings/chat`).
- **Script** `scripts/growth-mocks-server.ts` starts the mocks locally.
- **Docs**: docs/developer-growth.md, plus updates to configuration, capability matrix, known limitations, INTEGRATION_STATUS, TD-20, S-23 and KNOWN_ISSUES 27.
- **Verified**: see TEST_HISTORY. Only against local mocks; no real GitHub, Discord or Telegram call was made.

## Cycle 20 (2026-12-23): ContentForge and AnswerSense (Phase C item 15)

- **Crawler**: the page extract now stores main-content headings, with their position among the text blocks, and reads `<summary>` text (FAQ accordions).
- **New package `@sitesense/content`**:
  - `analyzeAnswerReadiness` (AnswerSense): 9 deterministic checks with evidence and a per-page status;
  - `buildDraftPrompt` / `createDraft` / `editDraft` / `reviewDraft` (ContentForge).
- **Migration 0013**: `content_drafts` (in backups), with status changes done as conditional updates.
- **Pages**: Answer readiness (`/app/answers`, Intelligence) and Content drafts (`/app/content` and `/app/content/[id]`, Growth). Drafts show their provenance and sources, can be edited (the generated text is kept), and can be approved or discarded.
- **Bugs found while testing**:
  - The prompt builder stripped its own `<page>` delimiters along with injected ones. Caught by a test and fixed.
  - The `answer.faq-candidate` mutation survived the first tests. A test was added for a page that has the markup.
  - FAQ evidence was not shown on the page; it is now.
- **Docs**: docs/content.md, capability matrix, TD-19, S-22.

## Cycle 19 (2026-12-23): AI provider abstraction, Anthropic first (Phase C item 14)

- **`@sitesense/integrations` Anthropic provider** on the integration contract:
  - written with plain `fetch` against the Messages API (`anthropic-version: 2026-10-21`; shapes checked in the official docs on 2026-12-23);
  - the key is encrypted in the integrations store;
  - model and prices are configurable, with list prices as defaults, including Haiku 5.5's long-prompt tier;
  - health uses the free Models API;
  - retries follow the documented rules (`x-should-retry`, `retry-after`, 0.5 to 8 s backoff with jitter, no retry on a spend cap);
  - timeout per attempt.
- **New package `@sitesense/ai`**: `generate()` handles "not connected" as a result, reserves the worst case against the `ai_tokens` and new `ai_cost_cents` budgets, settles to real usage, logs every call, and labels output with provenance.
- **Migration 0012**: the `ai_calls` table (in backups) and the `ai_cost_cents` budget for existing workspaces (0).
- **Settings → AI**:
  - status "Built, needs an Anthropic API key to connect";
  - connect form that keeps input after a refused submit;
  - connections, with check, turn off and remove;
  - budgets, 30-day usage and recent calls;
  - a budgeted test prompt.
- **`SITESENSE_ANTHROPIC_BASE_URL`** for a gateway or the local mock, and `scripts/anthropic-mock-server.ts`.
- **Bugs found while testing**:
  - Custom prices showed float noise (0.30000000000000004); fixed by rounding the derived cache prices.
  - Costs under $0.0001 showed as "$0.0000"; they now show as "under $0.0001".
- **Docs**: docs/ai.md, configuration, capability matrix ("implemented, not verified against Anthropic"), INTEGRATION_STATUS research record, TD-18, S-21.

## Cycle 18 (2026-12-23): ConversionPilot, first-party events and experiments (Phase C item 18)

- New package `@sitesense/conversion-pilot`:
  - pure functions: variant assignment (FNV-1a with a murmur3 finalizer), goal and funnel matching, the pooled two-proportion z-test with "not enough data" states and a 95 % interval, payload validation, bot and opt-out detection;
  - the tracking script (`script.ts`, under 4 KB, no dependencies);
  - `ingest.ts`: the collection handler written against standard Request/Response, tracking settings, goals, funnels, experiments, reports.
- Migration 0011: `conversion_sites`, `conversion_events`, `conversion_goals`, `conversion_funnels`, `experiments`, `experiment_exposures` (all in backups). No IP column anywhere.
- Routes: `POST`/`OPTIONS /api/collect` and `GET /api/collect/script.js`.
- Retention: the scheduler tick deletes events and exposures older than each website's retention. "Delete collected data" purges one website.
- Experiments use the existing `experiments` budget as "running at once".
- UI: Growth → Conversions (overview, goals, funnels, experiments, install snippet, tracking settings, purge) and an experiment page with the result in plain words. Controlled forms keep input after a refused submit.
- Bugs found by the new tests, fixed before commit:
  - FNV-1a's lowest bit is the parity of the input bytes, so `hash % 2` gave every two-variant experiment the same split. Fixed with a murmur3 finalizer in server and script.
  - SPA navigations re-sent the original `document.referrer`, attributing every in-page view to the first referrer. Only the first pageview carries it now.
  - `conversionOverview` overwrote the events total with the top-events list.
  - Starting a stopped experiment reported a budget error instead of "only a draft can be started".
- Test infrastructure:
  - The supervisor test waited a fixed 1.5 s for four crash/restart cycles and failed under full-suite load. It now waits for the circuit to open, with a 15 s deadline.
  - The slow-BEGIN restore test had a 10 s limit, tighter than the suite's 30 s; under the parallel PostgreSQL run, creating and migrating two databases exceeded it. It now uses 30 s.
- Docs: docs/conversions.md (setup, privacy, endpoint, statistics, limits), capability matrix, TD-17, S-20.

## Cycle 17 (2026-12-23): JavaScript rendering with Playwright (Phase B item 8)

- New package `@sitesense/renderer`, built on `playwright-core` 1.66.1 and Chrome Headless Shell 161.0.8219.4. It was installed with Playwright's own installer (user approval of 2026-12-23).
  - `createRenderer` and `rendererStatus`.
  - Every browser request is intercepted. The document is served from the fetched HTML. Other requests go through `safeFetch`, the SSRF guard.
  - Navigations away get a 204 and are refused. WebSockets are closed. Service workers, downloads and dialogs are blocked or dismissed.
  - Images, media and fonts are skipped.
  - Each page has its own context and caps of 60 requests, 8 MB and 15 s.
- Crawler: an optional `render` hook with a per-run page cap. `CrawlPage.rendering` stores the time, requests, cap flag and refused requests; `CrawlResult.rendered` counts the rendered pages.
- `crawl.website`:
  - renders when the website opts in;
  - costs and consumes the new `render_pages` budget;
  - records `crawls.rendering`;
  - crawls normally when Chromium is missing.
- Schema migration 0010:
  - `websites.render_js` and `render_max_pages`;
  - `crawls.rendering`;
  - a `render_pages` budget backfill for existing workspaces.
- UI: a JavaScript rendering panel on the website page showing availability, a controlled form for the switch and the page cap, and a "Rendered" column in the crawl history.
- CI: Chromium is cached and installed in the PostgreSQL 17 job (`SITESENSE_TEST_RENDER=1`). The PostgreSQL 16 job tests the "unavailable" path.
- Docker: optional `SITESENSE_RENDERING=1` build argument; no browser by default.
- Bug found by test: aborting a refused navigation replaced the DOM with Chromium's error page. Fixed by answering with 204.
- Docs: docs/rendering.md, install.md, configuration.md, capabilities, TD-16, S-19.

## Cycle 16 (2026-12-23): RankSense from Search Console positions (Phase B item 13)

- New pure package `@sitesense/rank-sense`: `positionHistory`, `movementWindows` and `detectMovements`.
  - Movements are week over week, impression-weighted, with a threshold of 3 places and at least 20 impressions in each week.
- `packages/autopilot/src/rank-ops.ts`:
  - `checkRankMovements` requires two fully synced weeks. When queries dropped, it sends one `rank` notification per website and week through `notify()`, which reaches webhooks and email. The dedupe key `rank:<website>:<day>` is checked over all time with the new `repo.notificationExists`.
  - `scheduleSearchConsoleSyncs` is called from `tick()`. It proposes a daily 28-day `gsc.sync` per connected property when the last sync started more than 20 hours ago and none is in flight.
- `gsc.sync` runs the rank check after a successful sync and returns `rankDrops`. A failing check is logged and does not fail the sync.
- Policy:
  - new workspaces get the default rule `gsc.sync` allow low;
  - data migration `0009_gsc_sync_policy.sql` adds it to existing workspaces and keeps an admin's own rule.
- Webhook event choice "Search Console position drops" (`notification.rank`).
- `repo.gscQueryDaily`.
- UI: Intelligence → Rankings: drops and gains with impressions, per-query daily history, and an empty state that links to Search Console.
- Docs: docs/rankings.md; search-console.md "Daily sync"; capabilities (app and matrix).
- Tests:
  - `packages/rank-sense/test` (4);
  - `tests/rank-sense.test.ts` (3): notification and webhook delivery, dedupe past one day, coverage, gains and small moves, migration;
  - `tests/search-console.test.ts`: scheduled tick → policy → queue → sync against the mock → notification → webhook delivery, with no double proposal.
- Bug found by mutation: ignoring the previous week's impressions was not caught at first. A "thin baseline" case was added and now catches it.
- Browser check of the built app with locally seeded rows: drops table, history link, 320 px with no overflow, fields labelled.

## Cycle 15 (2026-12-23): KeywordBrain from Search Console rows (Phase B item 11)

- New pure package `@sitesense/keyword-brain`:
  - `totals` and `aggregate` (by query or page; CTR from sums; impression-weighted position);
  - `compare` (observed differences, new/gone);
  - `strikingDistance` (positions 8 to 20 inclusive, at least 20 impressions, top page);
  - `cannibalization` (at least 50 impressions; two or more pages, each with at least 10 % and 10 impressions);
  - `periods`.
- `@sitesense/keyword-brain/report`: `keywordReport` ends the period on the latest stored day. It compares with the previous period only when that period is fully synced, and flags partly covered periods.
- Database: `gscPairTotals` (SQL sums per query and page) and `gscDailyTotals`.
- UI: Intelligence → Keywords.
  - Website and period (7/28/90 days) pickers.
  - A provenance line naming the property, the date range and the time it was fetched.
  - Totals with changes, queries, striking distance, competing pages and pages.
  - Without data: "Keyword data appears here after you connect Google Search Console and sync it", with a link.
- Tests:
  - `packages/keyword-brain/test` (5) on fixture rows;
  - `tests/keywords.test.ts` (2), database-backed: no data, partial coverage, a fully covered comparison, competing pages, daily totals, workspace isolation.
  - Mutation checks, all caught: inexact weighting → 4 failures; unweighted SQL position → 2; comparison with an uncovered period → 1; exclusive bounds → 1; single page counted as competing → 1; wrong CTR → 1.
- Browser check of the built app at 320 px, with locally seeded rows shaped like Search Console data. They were written into the scratch instance only and labelled "UI check (not Google)". No overflow, fields labelled.
- Verified: 170/170 (+2 skipped) PGlite, 172/172 PostgreSQL 17.12; typecheck clean; web build ok.

## Cycle 14 (2026-12-23): Google Search Console integration (Phase B item 10)

Built and verified against a local mock of Google's documented API only. It needs a Google OAuth client from the user before it can be run against Google.

- `packages/integrations/src/providers/oauth2.ts`: authorization code flow with PKCE (S256), code exchange, refresh, revoke. `OAuthError` reports RFC 6749 errors and `needsReconnect`.
- `packages/integrations/src/providers/search-console.ts`: the provider `google-search-console` (auth "oauth2"). It replaces the planned entry.
  - Configuration from `SITESENSE_GOOGLE_CLIENT_ID`, `SITESENSE_GOOGLE_CLIENT_SECRET` and `SITESENSE_PUBLIC_URL`, with Google's fixed endpoints. `configureSearchConsoleForTests` swaps in the mock.
  - `validate` consumes the single-use state (bound to user, workspace and provider; 10-minute TTL), exchanges the code with the verifier, and requires the Search Console scope and a refresh token.
  - Tokens are stored encrypted in the generic store and refreshed when they expire. On `invalid_grant` the connection is marked "error, connect again".
  - Health makes a real `sites.list` call. Property choice accepts readable permissions only. Revoke asks Google to revoke, then erases the tokens.
- Migration `0008_search_console`:
  - `oauth_states`: state hash and encrypted verifier. Runtime-only, so excluded from backups.
  - `gsc_syncs`.
  - `gsc_rows`: one row per property, date, query and page.
- Operation `gsc.sync`:
  - Read-only, low risk, budget `api_calls`, target `integration:<id>`.
  - Pages through `searchAnalytics.query` (date, query, page; web; final; 25,000 rows per request), at least 200 ms apart, at most 40 requests.
  - Upserts rows, so a revised day replaces the old numbers.
  - Quota errors fail the attempt, so it is retried with backoff.
- New `Operation.rate`: AutoPilot passes it to the job as a fabric rate quota (`gsc:<id>`, 24 per day).
- UI:
  - Settings → Search Console:
    - not configured: "Built, needs a Google OAuth client to connect", with setup steps;
    - configured: "Connect with Google";
    - per connection: property picker, Sync now, Check now, Remove;
    - recent syncs.
  - The callback `GET /api/oauth/google-search-console/callback` answers with fixed result codes and a relative redirect.
  - The Integrations page says the client is still needed.
  - The CSP `form-action` now also allows `https://accounts.google.com`.
- Bugs found and fixed:
  - The callback first redirected to `req.url`'s origin, which Next.js reports as `localhost`. The browser was sent to another host without its session cookie. It now uses a relative `Location`. Found in the browser check.
- Tests:
  - `tests/search-console.test.ts` (10) against `tests/fixtures/google-mock.ts`, a strict mock covering PKCE, single-use codes, exact redirect URI, client auth, Bearer tokens, rowLimit bounds, paging, Google error JSON and 429 quota errors.
  - The `csp.test.ts` form-action assertion.
  - `tests/integrations.test.ts` now uses Bing as its "planned" example.
  - Mutation checks, all caught:
    - no PKCE verifier → 8 failures;
    - reusable state → 1;
    - no user binding → 1;
    - no state expiry → 1;
    - never refresh → 2;
    - no pacing → 1;
    - no rate quota → 2;
    - no reconnect status → 1;
    - no remote revoke → 1;
    - unverified property accepted → 1.
- Browser check in the built app:
  - unconfigured page;
  - configured page (placeholder client values; "Connect with Google" was not clicked, so nothing went to Google);
  - forged state → "expired or already used";
  - `error=access_denied` → "cancelled";
  - Integrations page wording;
  - 320 px, no overflow, all fields labelled.
  - The property picker form was not exercised in the browser, because that needs a connection; it is covered by the server-side tests.
- Verified: 163/163 (+2 skipped) PGlite, 165/165 PostgreSQL 17.12; typecheck clean; web build ok.

## Cycle 13 (2026-12-23): CompetitorGraph and backlink discovery (Phase B item 12)

- New package `@sitesense/competitor-graph` (pure): `pageTerms` (words and repeated two-word phrases, headings weighted, English stopwords), `topicOverlap` (shared, competitor-only, own-only topics counted in pages), `backlinksTo` (links from one site to another, one per source/target, followed wins), `checkCompetitorUrl`.
- Migration `0007_competitor_graph`: `competitors`, `competitor_crawls`, `competitor_pages` (inventory + topic terms), `backlinks` (source kind competitor/website, source id, last crawl, first/last seen, lost). All in backups. Repository in `packages/database/src/competitors.ts`.
- Operation `crawl.competitor` (low risk, read-only, concurrency key per competitor, budget `crawl_pages`): robots.txt, page budget (default 100, max 2,000), 1 s delay, two requests at a time, SSRF checks, no external link checks. Stores the inventory, records links to the user's website and marks earlier links lost only when their source page was fetched again without them.
- Website crawls now also record links to the workspace's other websites as backlinks (source kind "website").
- UI: Intelligence → Competitors (add form keeps input on refusal, SSRF pre-check, crawl, remove), competitor detail (inventory, topics, links to you, provenance line), Backlinks (filters by website and present/gone, evidence per link). docs/competitors.md.
- Bugs found and fixed:
  - `sameSite()` ignored the port, so two sites on one host (all local fixtures, or `example.com:8080` vs `example.com`) counted as one: the competitor crawl crawled the user's site as internal pages. It now compares the explicit port; the crawl's link `internal` flag uses it too.
  - Topic phrases were joined across sentence and title/heading boundaries ("guide crawl"); text is now split on punctuation first.
- Found by CI (run 51308155059): the PostgreSQL pool had no "error" listener, so an idle connection closed by the server crashed the process (in CI: the test database being dropped). Fixed in `packages/database/src/client.ts` (logs `db.pool.connection-lost`); new PostgreSQL-only test terminates idle backends and checks the pool still answers.
- Browser check in the built app (fresh scratch data dir, local fixture sites): own-site URL refused with input kept; private competitor refused by the SSRF pre-check with input kept; with "allow private" added; crawl succeeded through the worker (4 pages, 3 links, robots-disallowed page listed as such, not fetched); detail and Backlinks pages show the data with provenance; 320 px no horizontal overflow on all three pages; all fields labelled; no CSP violations.
- Tests: `packages/competitor-graph/test/graph.test.ts` (6), `tests/competitors.test.ts` (4), one more in `packages/core/test/url.test.ts`. Mutation checks: lost marking not limited to re-fetched pages → 1 failure; external link checks on in competitor crawls → 1; port ignored in `sameSite` → 4; "followed wins" removed → survived at first (test used two different URLs), fixed with a new test → 1.
- Verified: 153/153 (+2 skipped) PGlite, 155/155 PostgreSQL 17.12; typecheck clean; web build ok.

## Cycle 12 (2026-12-23): SiteAudit expansion (Phase B item 9)

- Structured data (`packages/site-audit/src/schema-org.ts`, `schema-vocabulary.ts`): JSON-LD nodes are walked through `@graph`, arrays and nesting. New checks: `schema.context-missing`, `schema.type-case`, `schema.unknown-type` (against a built-in hierarchy of 847 schema.org types, with a "did you mean"), `schema.missing-required` and `schema.missing-recommended` (the properties Google documents for 15 rich result types, each finding linking the Google Search Central page), `schema.invalid-date` (ISO 8601) and `schema.breadcrumb-invalid`. Rules apply to subtypes (Restaurant is a LocalBusiness); FAQ Question/Answer rules apply only inside an FAQPage.
- Indexability: `canonical.chain`, `canonical.loop`, `canonical.robots-blocked`, `canonical.to-noindex`, `canonical.cross-domain`, `sitemap.canonicalized`; `canonical.non-200` now says when the target redirects and where to.
- hreflang: codes validated against ISO 639-1, ISO 15924 scripts and ISO 3166-1 alpha-2 (`en-UK` suggests `en-GB`, underscores and three-letter codes are refused); new `hreflang.bad-target`, `hreflang.duplicate-code`, `hreflang.missing-self`, `hreflang.no-x-default`.
- Bugs found and fixed:
  - `<meta name="robots" content="none">` was not treated as noindex/nofollow anywhere (audit, crawler nofollow, sitemap export). New `robotsDirectives()` in `@sitesense/crawling` handles `none` and crawler-scoped `X-Robots-Tag` values (`otherbot: noindex` no longer counts for Googlebot); used by the audit, crawler, link storage and the sitemap export.
  - `canonical.noindex-conflict` and the start-page noindex check ignored the `X-Robots-Tag` header.
  - Canonical targets were compared without URL normalization, so a canonical differing only in a default port or query order looked like another URL (and the sitemap export dropped such pages).
  - Canonical and hreflang targets that no page links to were never fetched, so "canonical points to a redirect" could not be seen for them. The crawler now queues same-site canonical and hreflang targets (`via: "reference"`), within the page budget and robots rules.
- Audit now has 65 distinct checks (was about 46). User docs: docs/audit-checks.md.
- Tests: `packages/site-audit/test/expansion.test.ts` (10) on a new fixture site `tests/fixtures/audit-site.ts`; `tests/fixtures/site.ts` gained a generic `startRouteSite`. Mutation checks: `none` not treated as noindex → 3 failures; FAQ-only rule scope removed → 1; header scoping removed → 2; self-canonical sitemap URLs flagged → 1.
- Verified: 142/142 (+1 skipped) PGlite, 143/143 PostgreSQL 17.12; typecheck clean; web build ok.

## Cycle 11 (2026-12-23): nonce-based Content Security Policy

- `apps/web/proxy.ts` now runs for every page and sets a CSP with a fresh 16-byte nonce on the request (Next.js tags its scripts with it) and the response: `script-src 'self' 'nonce-…' 'strict-dynamic'`, `style-src 'self' 'nonce-…'`, `object-src 'none'`. No `'unsafe-inline'` in production. API routes and `/_next` assets get `default-src 'none'`. Closes SECURITY_REVIEW S-2 and known issue 4.
- Styles dropped `'unsafe-inline'` too: the one inline `style` attribute (duplicates page bar) became an SVG.
- Verified in the built app: every page hydrates with no violations; a server action (refused email connection) still works and keeps input; client-side navigation works; injected inline script, inline handler, `javascript:` link and `style` attribute are blocked; 320 px has no overflow.
- Found while testing: on the duplicates page the streamed content stayed behind "Loading…". The cause was the hidden browser pane (no animation frames, which React's reveal waits for), not CSP: running the pending reveal by hand worked with no violations.
- Verified: 132/132 (+1 skipped) PGlite, 133/133 PostgreSQL 17.12; typecheck clean; web build ok.
- MASTER_ROADMAP: Phase A done, Phase B current.

## Cycle 10 (2026-12-23): rate quotas on the Execution Fabric

- Jobs can carry `rateKey`, `rateLimit` and `ratePeriodMs` ("at most N starts per period"; periods up to one day; validated on enqueue). Migration `0006_rate_quotas` adds the columns and a `job_claims` table (excluded from backups).
- `claimJob` skips jobs whose key is out of quota and records each claim in the same statement, under the existing claim lock, so quotas hold across workers. Retries count as starts. Jobs waiting for quota stay queued with no attempt used. Old claim records are pruned during reaping.
- Webhook deliveries: 60 attempts per minute per webhook. Email: 20 per minute per SMTP connection.
- Found while testing: 16 concurrent claimers on 4 PostgreSQL connections did not expose the race when the claim lock was removed (the window is too small to hit reliably). Added a deterministic test: another connection holds the lock with a claim in flight; the claim must wait and then see the quota used. It fails without the lock.
- MASTER_ROADMAP: Phase A item 6 marked done.
- Verified: 128/128 (+1 PostgreSQL-only skipped) on PGlite, 129/129 on PostgreSQL 17.12; typecheck clean; web build ok.

## Cycle 9 (2026-12-23): secret key rotation

- `repo.rotateSecrets(db, oldKey, newKey, { dryRun })`: locks and decrypts every webhook secret and integration credential with the old key, and only if all succeed re-encrypts them with the new key, in one transaction. Failures throw `SecretRotationError` with the table and id of each record.
- CLI: `sitesense secrets rotate [--dry-run] [--write-env]` (old key from `SITESENSE_SECRET_KEY`, new key only from `SITESENSE_NEW_SECRET_KEY`; key flags are refused) and `sitesense secrets generate`. Closes known issue 9.
- docs/configuration.md: the rotation procedure (stop, back up, dry run, rotate, update the key, test, keep the old key until checked).
- Tests: rotation of webhook secrets, SMTP-style credentials, connections without a credential and revoked ones; rotating back; dry run writes nothing; a wrong key or a single unreadable record changes nothing; short or unchanged keys refused.
- Test infrastructure: whole test files failed now and then with "Hook timed out in 10000ms" in `beforeAll` (starting PGlite and migrating, 16 files at once). Raised `hookTimeout` to 60 s in `vitest.config.ts`; 4 runs in a row then passed. No assertion changed.
- Verified: 121/121 on PGlite and PostgreSQL 17.12; typecheck clean; web build ok; CLI run end to end.

## Cycle 8 (2026-12-23): shared rate limits in the database

- Migration `0005_shared_rate_limits`: `rate_limits` table (excluded from backups). `repo.rateLimitHit` is one atomic fixed-window upsert; `rateLimitExceeded` checks without counting; `pruneRateLimits` removes ended windows. Limit names are stored as SHA-256 hashes.
- `apps/web/lib/rate-limit.ts` now counts in the database, so limits hold across web replicas (closes S-5). Limits are named in one `LIMITS` table.
- Invalid API keys: 30 per 10 minutes per client address, then 429 before any key lookup, and 1000 per 10 minutes from all addresses (closes S-11).
- Found while verifying in the running app: Next.js fills `X-Forwarded-For` only when the request has none, so a client talking to SiteSense directly can choose its address; a forged header got its own bucket. Changes: the client address is now the last `X-Forwarded-For` entry (the proxy's), and limits that do not depend on the address were added (30 sign-ins per email from all addresses; the all-address invalid-key cap). Docs say to run behind a reverse proxy that sets the header (S-15).
- Tests: two connections sharing one limit on PostgreSQL, 40 concurrent hits with no lost count, window reset, hashing and pruning; API tests for the per-address and all-address invalid-key limits and a key whose window another replica used up; a new sign-in test for both login limits.
- Verified: 117/117 tests on PGlite and PostgreSQL 17.12; typecheck clean; web build ok; in the running app the 31st invalid key from one address got 429 with Retry-After.

## Cycle 7 (2026-12-23): SMTP email notifications

- **SMTP client** (`packages/core/src/smtp.ts`, no new dependency): EHLO, STARTTLS, implicit TLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA, QUIT; multi-line replies; timeouts; partial recipient refusals reported. Passwords only over verified TLS, no STARTTLS downgrade. Connects to the address the SSRF check approved (`resolvePublicHost`, factored out of `assertPublicUrl`). Header values are checked for CR/LF; non-ASCII subjects are RFC 2047 encoded; body is base64 UTF-8.
- **`smtp` provider** on the integration contract, replacing the planned entry: host, port (default by security mode), security (STARTTLS/TLS/none), username, password (encrypted in the generic store), from, up to 10 recipients, events, private-network opt-in. Plain SMTP is allowed only on a private network and without sign-in. Health runs a real connection check (EHLO, TLS, AUTH; no mail sent) and combines it with the last delivery outcome.
- **Delivery** as `email.deliver` fabric jobs (registered in `JOB_HANDLERS`), queued by `emitEvent` for the same `notification.*` events as webhooks, one concurrency slot per connection. Temporary failures retry 5 times with backoff; permanent refusals (5xx, refused sign-in) fail at once. A connection switches off after 20 failed emails in a row; turning it on resets the count.
- Migration `0004_email_notifications`: `email_deliveries` table (backed up) and `consecutive_failures` / `last_success_at` on `integrations`.
- **Settings → Email** page (form keeps input after a refused submit; Check connection, Send test, Turn off/on, Remove; recent emails), linked from Settings → Integrations and the nav.
- New settings: `SITESENSE_PUBLIC_URL` (full links in emails); `NODE_EXTRA_CA_CERTS` documented for private CAs.
- Test fixtures: an in-test SMTP sink (`tests/fixtures/smtp-sink.ts`) and a test-only self-signed certificate.
- Found while testing: the first "no password without TLS" test used a sink that refused STARTTLS with 503, so a downgrade mutation still passed. The test now uses a sink that offers AUTH but not STARTTLS, and the mutation fails it.
- Docs: MASTER_ROADMAP now marks finished Phase A items (3, 4, 5, 7) with "Done:".
- Verified: 107/107 tests on PGlite and PostgreSQL 17.12; typecheck clean; web build ok; browser check in the running app with a local sink. No real mail server or external recipient was used.

## Cycle 6 (2026-12-23): API tests

- `apps/web/test/api.test.ts` (14 tests) calls the real `/api/v1` route handlers with real API keys against a fresh database. Vitest aliases `@/`, `server-only` and `next/server` so the web app's code runs unmodified.
- Covered:
  - 401 for missing, unknown and revoked keys
  - 403 per scope; management scopes on a key grant nothing
  - workspace isolation: lists are filtered, and other workspaces' crawls, sitemaps, actions and websites return 404
  - 400 for non-UUID ids
  - findings JSON with provenance
  - formula-safe CSV with correct headers
  - the XML sitemap
  - crawl requests through AutoPilot, followed via `/actions/{id}`
  - 429 with `Retry-After` after 120 requests per key, without affecting other keys
- OpenAPI consistency tests:
  - The documented paths must equal the route files on disk.
  - Each endpoint's documented scope must be both sufficient and necessary.
- Fixes found by the tests:
  - Invalid `websiteId`, `severity`, `state` and `format` values were silently ignored. A typo in `websiteId` returned every crawl. They now return 400 `invalid_parameter`.
  - The sitemap endpoint's scope was undocumented in OpenAPI.
  - 400 was missing from the OpenAPI error responses.
- Checked that the tests catch regressions:
  - Removing the scope check made 2 tests fail.
  - Restoring the old routes made the parameter test fail.
- Security notes from the review: S-10 (keys not tied to the creator's current role; latent) and S-11 (invalid keys not rate limited; low).
- Verified: 90/90 tests on PGlite and PostgreSQL 17.12; typecheck clean; web build (which now also typechecks the web tests) ok.

## Cycle 5 (2026-12-23): integration framework contract

- New package `@sitesense/integrations`:
  - The `IntegrationProvider` contract.
  - A registry of the 1 available and 25 planned providers.
  - Lifecycle functions (connect, check health, enable/disable, revoke, overview) that refuse planned providers and audit every change.
- Migration `0003_integration_contract`:
  - The `integrations` table gains label, config and created_by, and allows several connections per provider.
  - A new `integration_health` table, excluded from backups.
- Generic store functions: `createIntegration`, `integrationSecret`, `setIntegrationStatus`, `revokeIntegration`. Revoking erases the credential and keeps the record.
- Webhooks are the first provider. Their validation (including the SSRF check) moved into the provider. Create, toggle and delete in the UI now go through the lifecycle, and the existing webhook tests passed unchanged.
- Settings → Integrations is generated from the registry. For owners and admins it lists connections with state, last health and "Check now". It lists planned providers with what each needs.
- Copy fix: the "Allow private network" hint now appears only when the address really is private, not when DNS fails.
- Tests (`tests/integrations.test.ts`, 4 new):
  - registry rules
  - the full lifecycle on a fake generic-store provider, including encrypted credentials, health, disable, revoke and audit
  - workspace isolation
  - webhooks through the contract, with health taken from real delivery results
- Verified:
  - 76/76 tests on PGlite and PostgreSQL 17.12.
  - Typecheck clean and web build ok.
  - In the browser:
    - Migration 0003 applied automatically to existing data.
    - Health checks showed "healthy" for a webhook with a past delivery and "unknown" for one without.
    - Deleting a webhook removed it from Integrations and recorded `integration.revoke`.
    - No overflow at 320px.

## Cycle 4b (2026-12-23): first CI run, restore race fixed

- First GitHub Actions run (private repo foulfoxhacks/sitesense):
  - The container job passed: compose config, image build, stack up with `--wait`, health reporting PostgreSQL and a running worker.
  - Typecheck, tests and web build passed on PostgreSQL 17.
  - PostgreSQL 16 failed one test twice, with two different symptoms: a 30 s hang, then "Empty or invalid backup file".
- **Bug: backup restore could lose data or hang.**
  - Cause: `restoreDatabase` created its readline interface before awaiting the transaction's BEGIN, and readline drops lines emitted before iteration starts.
  - When BEGIN was slow, part or all of the file was skipped. If the stream closed in that window, the loop waited forever.
  - Fix: open the file inside the transaction, forward read errors, and always close the streams.
- Regression test: restore through a deliberately slow BEGIN, plus a missing file must reject, not hang. It failed (hung) before the fix and passes after.
- Verified locally: 72/72 on PGlite and PostgreSQL 17.12. CI: see TEST_HISTORY.

## Cycle 4 (2026-12-23): signed webhook notifications

- Migration `0002_webhooks`: `webhooks` (secret AES-256-GCM encrypted) and `webhook_deliveries`. Both are included in backups.
- Every `notify()` emits `notification.<kind>`. Subscribed webhooks get one delivery row and one `webhook.deliver` job each.
  - The job carries an idempotency key per delivery and a concurrency key per webhook, with a limit of 2.
- Delivery details:
  - The request is a JSON POST signed with HMAC-SHA256 over `<timestamp>.<body>`, using `X-SiteSense-Signature: v1=…`.
  - Redirects are refused and the timeout is 10 s.
  - The SSRF check runs at send time unless the webhook opted into private networks.
  - The fabric retries up to 5 times with backoff.
  - A webhook is switched off after 20 failed deliveries in a row.
- The worker now uses a handler registry (`JOB_HANDLERS`), so new job types are one entry. `safeFetch` gained POST support.
- Settings → Webhooks page: add (secret shown once), send test, turn on/off, delete, and recent deliveries. Actions are audited. Only owners and admins can open it.
- `verifyWebhookSignature` is exported for receivers. docs/api.md describes the format.
- Verified:
  - 71/71 tests on PGlite and on PostgreSQL 17.12, including 7 new webhook tests against a real local HTTP receiver.
  - In the browser:
    - A private address is refused without the opt-in, and the URL stays typed.
    - Adding a webhook shows the secret once and clears the form.
    - "Send test" went through the supervisor's worker and arrived signed at a local receiver.
    - The page has no overflow at 320px.

## Cycle 3 (2026-12-23, commit 0813d94): packaging and CI

- Dockerfile (one image; entrypoint modes web | worker | supervised | cli; non-root), compose stack (PostgreSQL 17 + web + scalable workers), systemd units (supervisor + templated workers, hardened), and `.github/workflows/ci.yml` (typecheck, tests on PGlite and PostgreSQL 16/17, web build, image build, compose smoke test).
- Verified: the entrypoint's `web` and `cli` modes run outside a container, and an unknown mode exits 64. **Not verified:** image build, compose and systemd. There is no Docker or systemd here, and CI has not run.

## Cycle 1–2 (2026-12-23): PostgreSQL verification and Execution Fabric

- `scripts/pg-test-server.ts` starts a real PostgreSQL 17 server from the `embedded-postgres` binaries. `tests/helpers.ts` gives every test its own database when `SITESENSE_TEST_PG_URL` is set. A test asserts the driver, so a silent fallback to PGlite would fail.
- Migration `0001_execution_fabric`: job idempotency/concurrency/cancel columns, `workers` and `leases` tables.
- Queue fixes:
  - **Bug: lease fencing.** A worker whose lease had expired could overwrite the outcome of the worker that reclaimed its job. complete/fail now require `locked_by` and the running status.
  - **Bug: no limit on reclaims.** A job reclaimed after crashing on its last attempt was retried forever. It is now dead-lettered by `reapExpiredJobs`, and its action is settled as failed.
  - **Bug: duplicate scheduling.** Every worker ran the Observation Agent, so recrawls could be scheduled twice. A named lease now elects one scheduler.
  - Claims are serialized with an advisory lock, so concurrency limits hold across workers.
  - Idempotency keys; AutoPilot uses `action:<id>`.
  - Concurrency keys; AutoPilot uses one per action target.
  - Cooperative cancellation through heartbeats; `cancel()` on a running action now requests a stop.
  - Worker registry, plus a Workers panel on Health & recovery and worker counts in `/api/health`.
  - The worker claims only job types it knows.
- `scripts/e2e-multiworker.ts` checks real multi-process behaviour.
- Removed the empty `packages/auth` stub.
- Verified: 64/64 on PGlite and on PostgreSQL 17.12. Typecheck is clean and the web build succeeds. Multi-worker e2e passed. A worker was killed mid-crawl and recovery passed.

## Baseline (commit 74e5ec7)

Core platform as described in the README: crawler, audit, DuplicateSense, AutoPilot, auth/RBAC, API, backup, recovery supervisor, web, CLI. 52/52 tests on PGlite.
