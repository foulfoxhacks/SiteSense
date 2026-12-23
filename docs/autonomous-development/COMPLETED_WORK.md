# Completed work

Newest first. Each entry gives the commit, what changed and how it was verified.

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
