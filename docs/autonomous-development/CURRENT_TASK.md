# Current task

**Cycle 8: Shared rate limiter in the database** (NEXT_ACTIONS item 1). Not started; selected as next.

Acceptance criteria:
- `apps/web/lib/rate-limit.ts` keeps its counters in PostgreSQL/PGlite instead of process memory, so login and API-key limits hold across web replicas (closes SECURITY_REVIEW S-5).
- Requests with an invalid or revoked API key are limited per client IP (closes S-11), and the limit returns 429 with `Retry-After`.
- `apps/web/test/api.test.ts` keeps passing.
- New tests: two "replicas" (two database connections) share one limit; windows reset; separate keys do not affect each other.
- Old counter rows are cleaned up so the table does not grow without bound.
