# Test history

How to run:

```sh
pnpm test                                   # PGlite (in-memory)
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
| 2026-12-23 | dev/adp, cycle 1–2 | 64/64 | 64/64 (17.12) | clean | ok | multi-worker e2e passed (8 crawls, 2 workers, 4/4 split); crash test passed (takeover after 75 s, attempt 2 succeeded) |
