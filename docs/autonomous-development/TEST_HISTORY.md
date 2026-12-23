# Test history

How to run:

```sh
pnpm test                                   # PGlite (in-memory); includes apps/web/test (API route handlers)
pnpm typecheck
# Real PostgreSQL 17 (keep running in another terminal):
pnpm pg:server --port 54329
SITESENSE_TEST_PG_URL=postgres://sitesense@127.0.0.1:54329/sitesense_test pnpm test
# Multi-process check against a deployment with workers running:
DATABASE_URL=postgres://... pnpm tsx scripts/e2e-multiworker.ts --url http://127.0.0.1:59991/ --count 8 --sites 3
```

| Date | Commit / branch | PGlite | PostgreSQL | tsc | Web build | Notes |
|---|---|---|---|---|---|---|
| 2026-12-23 | baseline 74e5ec7 | 52/52 | not run | clean | ok | |
| 2026-12-23 | dev/adp, cycle 13 (CompetitorGraph) | 153/153 + 2 skipped (PostgreSQL-only) | 155/155 (17.12) | clean | ok | new `tests/competitors.test.ts` (4), `packages/competitor-graph/test/graph.test.ts` (6), 1 in `url.test.ts`; mutation checks: lost marking unscoped → 1 failure, external checks on → 1, port ignored in sameSite → 4, followed-wins removed → 1 (after adding a test; it first survived). Browser check of Competitors/Backlinks in the built app. CI 51308155059 on 3fce746 failed: PostgreSQL 16 job, all tests passed but an unhandled `57P01 terminating connection` error from an idle pooled connection crashed the run. Root cause: the PostgreSQL pool had no "error" listener. Fixed in `client.ts` and covered by a new PostgreSQL-only test (`tests/database.test.ts`, "survives the server closing an idle connection"); with the listener removed, that test produces 3 uncaught exceptions. CI 51309350431 on 7f748cf: green (PGlite, PostgreSQL 16, PostgreSQL 17, container) |
| 2026-12-23 | dev/adp, cycle 12 (SiteAudit expansion) | 142/142 + 1 skipped (PostgreSQL-only) | 143/143 (17.12) | clean | ok | new `packages/site-audit/test/expansion.test.ts` (10) on `tests/fixtures/audit-site.ts`; mutation checks: robots `none` not noindex → 3 failures, FAQ rule scope removed → 1, X-Robots-Tag crawler scoping removed → 2, self-canonical sitemap URLs flagged → 1. CI run 51304460559 on 29430cb green (PG16, PG17, PGlite, container) |
| 2026-12-23 | dev/adp, cycle 11 (nonce CSP) | 132/132 + 1 skipped (PostgreSQL-only) | 133/133 (17.12) | clean | ok | new `apps/web/test/csp.test.ts` (4); mutation checks: `'unsafe-inline'` back in script-src → 2 failures, fixed nonce → 1, nonce not passed to Next.js → 1. Browser (built app): all 17 app pages plus login and 404 hydrate with no CSP violations; injected inline script, inline handler, `javascript:` URL and style attribute were blocked. CI run 51300648003 on 6a3ca4e green (PG16, PG17, PGlite, container) |
| 2026-12-23 | dev/adp, cycle 10 (rate quotas) | 128/128 + 1 skipped (PostgreSQL-only) | 129/129 (17.12) | clean | ok | new `tests/quotas.test.ts` (8); mutation checks: claims not recorded → 5 failures; claim lock removed → the brute-force test (16 claimers) still passed, so a deterministic test with a claim in flight on another connection was added, and it fails without the lock. CI run 51299380086 on e1beb1d green (PG16, PG17, PGlite, container) |
| 2026-12-23 | dev/adp, cycle 9 (key rotation) | 121/121 (4 runs in a row) | 121/121 (17.12) | clean | ok | new `tests/secrets.test.ts` (4); mutation: writing before every record is checked → 1 failure. CLI run on a fresh embedded database: dry run, wrong key (lists 2 records, changes nothing), rotation with `--write-env`, credentials decrypt with the new key. Found: PGlite start-up in 16 parallel test files sometimes exceeded the 10 s hook timeout; `hookTimeout` raised to 60 s. CI run 51297977457 on 66f1f2a green (PG16, PG17, PGlite, container) |
| 2026-12-23 | dev/adp, cycle 8 (shared rate limits) | 117/117 | 117/117 (17.12) | clean | ok | new `tests/rate-limit.test.ts` (5), `apps/web/test/login.test.ts` (2), 3 more API tests; mutation checks: in-memory counter → 2 failures; no pre-check → 1; first X-Forwarded-For entry → 1; no all-address cap → 1; no per-email cap → 1. Running app: 31st invalid key from one address → 429 with Retry-After. CI run 51296089034 on a9788d3 green (PG16, PG17, PGlite, container) |
| 2026-12-23 | dev/adp, cycle 7 (SMTP email) | 107/107 | 107/107 (17.12) | clean | ok | 17 new tests in `tests/email.test.ts`; mutation checks: STARTTLS downgrade → 1 failure; SSRF check skipped → 1; header CR/LF kept → 1; permanent errors retried → 2. Browser check: refused submit kept input, Check connection healthy, test email received by a local sink, 320px no overflow. CI run 51294475650 on d8ac8cf green (PG16, PG17, PGlite, container) |
| 2026-12-23 | dev/adp, cycle 6 (API tests) | 90/90 | 90/90 (17.12) | clean | ok | mutation checks: scope check removed → 2 failures; old routes → parameter test fails; CI run 51289280951 on ab3d93a green (PG16, PG17, PGlite, container) |
| 2026-12-23 | cf0c249, cycle 5 (integration contract) | 76/76 | 76/76 (17.12) | clean | ok | browser check of Integrations (health checks, revoke via Webhooks page, 320px); CI run 51287731852 on cf0c249 green (PG16, PG17, PGlite, container) |
| 2026-12-23 | 991e2a9, cycle 4b (restore fix) | 72/72 | 72/72 (17.12) | clean | not rerun (no web changes) | CI run 51275453614 on 9838bf6: container job passed; PG17 passed; PG16 exposed the restore race. CI run 51280772783 on 991e2a9: all jobs green (PG16, PG17, PGlite, container) |
| 2026-12-23 | 9838bf6, cycle 4 (webhooks) | 71/71 | 71/71 (17.12) | clean | ok | browser check of Settings → Webhooks; test delivery received by a local receiver through the supervisor's worker |
| 2026-12-23 | 0813d94, cycle 3 (packaging) | not rerun (no runtime code changed; covered by the cycle 4 run) | not rerun | not rerun | not rerun | entrypoint web/cli modes run locally; Docker/systemd unverified |
| 2026-12-23 | 58fd287, cycle 1–2 | 64/64 | 64/64 (17.12) | clean | ok | multi-worker e2e passed (8 crawls, 2 workers, 4/4 split); crash test passed (takeover after 75 s, attempt 2 succeeded) |
