# Current task

**Cycle 6: API tests** (NEXT_ACTIONS item 1). Not started; selected as next.

Acceptance criteria:
- Tests that call the `/api/v1` Next route handlers directly with real API keys against a fresh database:
  - missing or invalid key → 401
  - revoked key → 401
  - a key without the needed scope → 403
  - workspace isolation (a key never sees another workspace's websites, crawls or findings)
  - the rate limit returns 429 with `Retry-After`
  - CSV and JSON exports have the right content types and escape formula-leading cells
  - crawl creation goes through the AutoPilot policy
- The tests run in CI on PGlite and PostgreSQL 16/17.
- Close SECURITY_REVIEW S-6 and KNOWN_ISSUES 5 when they pass.
