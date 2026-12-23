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
