# Configuration

All settings are environment variables. The CLI reads `.env` from the current directory. Nothing else is configured outside the database.

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `DATABASE_URL` | `pglite://<SITESENSE_DATA_DIR>/db` | all | `postgres://…` for PostgreSQL, `pglite://<dir>` for embedded, `memory://` for an in-memory database (tests). |
| `SITESENSE_DATA_DIR` | `./.sitesense-data` | all | Embedded database, lock file and recovery state (`recovery/status.json`, `recovery/incidents.jsonl`). |
| `SITESENSE_SECRET_KEY` | none; `init` generates one | web, worker, CLI | Key for AES-256-GCM encryption of stored integration credentials. Losing it makes those credentials unrecoverable. |
| `PORT` | `3000` | supervisor, web | HTTP port of the web app. |
| `SITESENSE_EMBEDDED_WORKER` | set by the supervisor | web | `1` runs the job worker inside the web process. The supervisor sets this for the embedded database. |
| `SITESENSE_WEB_MODE` | `start` if a build exists | supervisor | `dev` runs `next dev`. |
| `SITESENSE_LOG_LEVEL` | `info` | all | `debug`, `info`, `warn` or `error`. Logs are JSON lines on stderr, with secrets redacted. |
| `SITESENSE_DB_POOL` | `10` | PostgreSQL only | Connection pool size per process. |
| `SITESENSE_AUTO_MIGRATE` | unset | worker | `1` makes a standalone worker apply migrations on start. The web app always applies them. |
| `SITESENSE_ALLOW_PGLITE_WORKER` | unset | worker | `1` lets the standalone worker open an embedded database. Only for when the web app is not running. |
| `WORKER_HEALTH_PORT` | unset | worker | Exposes the worker's health check over HTTP on this port. |
| `SITESENSE_PUBLIC_URL` | unset | worker | Base URL of the web app, for example `https://sitesense.example.com`. Email notifications then contain full links; without it they name the page path. |
| `NODE_EXTRA_CA_CERTS` | unset | worker, web | Standard Node.js setting: a PEM file of extra trusted CAs. Use it when your SMTP server has a certificate from a private CA. |
| `SITESENSE_TEST_PG_URL` | unset | tests | Runs the database tests against a real PostgreSQL server; each test file gets its own database. |
| `SITESENSE_PG_BIN` | bundled binaries | `scripts/pg-test-server.ts` | Directory holding `initdb` and `postgres` for the local test server. |

Per-website crawl settings (page budget, depth, delay, recrawl interval, private-network opt-in) are stored in the database. Set them when adding the website in the web app. To change them later, pass `sitesense crawl` flags (`--max-pages`, `--max-depth`, `--delay-ms`, `--allow-private`), which save the new values. The web app has no edit form for them yet. Policy rules and budgets are edited under AutoPilot → Policies & budgets.
