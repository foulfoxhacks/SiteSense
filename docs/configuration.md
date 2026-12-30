# Configuration

All settings are environment variables. The CLI reads `.env` from the current directory, or the file given with `--env-file <path>` (or `SITESENSE_ENV_FILE`), parsed like dotenv: values may be quoted, may contain `&` and `#`, and lines may start with `export `. Variables already set in the environment win. Nothing else is configured outside the database.

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `DATABASE_URL` | `pglite://<SITESENSE_DATA_DIR>/db`, except in production (see `SITESENSE_EMBEDDED_DB`) | all | `postgres://…` for PostgreSQL, `pglite://<dir>` for embedded, `memory://` for an in-memory database (tests). Hosted PostgreSQL such as Neon: use the URL as given (`?sslmode=require&channel_binding=require`); see [authentication.md](authentication.md#moving-to-neon). |
| `SITESENSE_EMBEDDED_DB` | unset (`init` writes `1` to `.env` when it sets up the embedded database) | all | In production (`NODE_ENV=production`, which `next start` and the Docker image set; `sitesense start` checks it too) a missing `DATABASE_URL` is refused unless this is `1`, so an env file that failed to load cannot silently start an empty embedded database. `sitesense doctor` warns when the embedded database is used in production. |
| `SITESENSE_ALLOW_PRIVATE_NETWORK` | unset (off) | web, worker, CLI | `1` lets the per-object "allow private network" opt-ins (websites, competitors, webhooks, email and Mastodon connections, `--allow-private`) take effect. Off: private, loopback and link-local targets are refused everywhere, whatever a workspace administrator ticked, and the UI says so. Enforced in the SSRF guard (`packages/core/src/url.ts`). Set it only on development or single-tenant installs. |
| `SITESENSE_SMTP_URL` | unset | web | Instance-level sender for sign-in emails (password reset, verification, invitations): `smtps://user:pass@host:465`, `smtp://user:pass@host:587` (STARTTLS) or `smtp://127.0.0.1:25?security=none` (local relay, no credentials). Percent-encode special characters in the user and password. Workspace email connections are never used for sign-in emails. See [authentication.md](authentication.md). |
| `SITESENSE_SMTP_FROM` | unset | web | Sender address for sign-in emails (required with `SITESENSE_SMTP_URL`, or `?from=` in the URL). |
| `SITESENSE_ENV_FILE` | unset | CLI | Env file to read instead of `./.env` (same as `--env-file`). |
| `SITESENSE_DATA_DIR` | `./.sitesense-data` | all | Embedded database, lock file and recovery state (`recovery/status.json`, `recovery/incidents.jsonl`). |
| `SITESENSE_SECRET_KEY` | none; `init` generates one | web, worker, CLI | Key for AES-256-GCM encryption of stored credentials (webhook signing secrets, SMTP passwords). Losing it makes those credentials unrecoverable. To change it, see [Rotating the secret key](#rotating-the-secret-key). |
| `SITESENSE_NEW_SECRET_KEY` | unset | CLI | Only for `sitesense secrets rotate`: the key to re-encrypt with. |
| `PORT` | `3000` | supervisor, web | HTTP port of the web app. |
| `SITESENSE_EMBEDDED_WORKER` | set by the supervisor | web | `1` runs the job worker inside the web process. The supervisor sets this for the embedded database. |
| `SITESENSE_WEB_MODE` | `start` if a build exists | supervisor | `dev` runs `next dev`. |
| `SITESENSE_LOG_LEVEL` | `info` | all | `debug`, `info`, `warn` or `error`. Logs are JSON lines on stderr, with secrets redacted. |
| `SITESENSE_DB_POOL` | `10` | PostgreSQL only | Connection pool size per process. |
| `SITESENSE_AUTO_MIGRATE` | unset | worker | `1` makes a standalone worker apply migrations on start. The web app always applies them. |
| `SITESENSE_ALLOW_PGLITE_WORKER` | unset | worker | `1` lets the standalone worker open an embedded database. Only for when the web app is not running. |
| `WORKER_HEALTH_PORT` | unset | worker | Exposes the worker's health check over HTTP on this port. |
| `SITESENSE_PUBLIC_URL` | unset (sign-in assumes `http://localhost:3000`) | web, worker | Base URL of the web app, for example `https://sitesense.example.com`. Sign-in uses it as its base URL and only trusted origin, passkeys use its host name as the relying party ID, and Google/GitHub redirect back to it. Email notifications then contain full links; without it they name the page path. Search Console needs it for its redirect URI. Set it in production. |
| `SITESENSE_GOOGLE_CLIENT_ID` | unset | web, worker | Google OAuth client ID (Web application) for Search Console. See [search-console.md](search-console.md). |
| `SITESENSE_GOOGLE_CLIENT_SECRET` | unset | web, worker | Its client secret. |
| `SITESENSE_ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | web, worker | Sends AI calls to another origin, such as your own API gateway or the local mock (`scripts/anthropic-mock-server.ts`). The API key is sent there. See [ai.md](ai.md). |
| `SITESENSE_GITHUB_API_BASE` | `https://api.github.com` | web, worker | Sends GitHub calls (and the token) to another origin, such as the local mock (`scripts/growth-mocks-server.ts`). See [developer-growth.md](developer-growth.md). |
| `SITESENSE_DISCORD_API_BASE` | `https://discord.com/api` | web, worker | Sends Discord webhook calls (and the webhook secret) to another origin, such as the local mock. |
| `SITESENSE_TELEGRAM_API_BASE` | `https://api.telegram.org` | web, worker | Sends Telegram Bot API calls (and the bot token) to another origin, such as the local mock. |
| `BETTER_AUTH_SECRET` | derived from `SITESENSE_SECRET_KEY` | web | Sign-in secret (32+ characters): signs session cookies and encrypts two-factor secrets and provider tokens. Unset: derived from `SITESENSE_SECRET_KEY` (HMAC-SHA256 with a fixed label), so upgrades need no new variable. Changing it signs everyone out and makes stored two-factor secrets unreadable. See [authentication.md](authentication.md#secrets). |
| `SITESENSE_GOOGLE_AUTH_CLIENT_ID` | unset | web | Google OAuth client for **sign-in** (separate from the Search Console client above; see [authentication.md](authentication.md#google-and-github)). Google sign-in is off unless both ID and secret are set. |
| `SITESENSE_GOOGLE_AUTH_CLIENT_SECRET` | unset | web | Its client secret. |
| `SITESENSE_GITHUB_AUTH_CLIENT_ID` | unset | web | GitHub OAuth app for sign-in. Off unless both are set. |
| `SITESENSE_GITHUB_AUTH_CLIENT_SECRET` | unset | web | Its client secret. |
| `TURNSTILE_SITE_KEY` | unset | web | Cloudflare Turnstile site key: shows the human check on the sign-in and password-reset pages. Off unless both Turnstile keys are set. |
| `TURNSTILE_SECRET_KEY` | unset | web | Turnstile secret key, used server-side with Cloudflare's siteverify. |
| `SITESENSE_TURNSTILE_VERIFY_URL` | Cloudflare's siteverify | web | Testing only: sends Turnstile checks (and the secret key) to another URL, such as a local mock. |
| `NODE_EXTRA_CA_CERTS` | unset | worker, web | Standard Node.js setting: a PEM file of extra trusted CAs. Use it when your SMTP server has a certificate from a private CA. |
| `SITESENSE_PLUGIN_DIR` | unset | web, worker, `sitesense mcp` | Folder of plugins to load at start (one subfolder per plugin). Plugins run isolated unless the policy marks them trusted; see [plugins.md](plugins.md). |
| `SITESENSE_PLUGIN_POLICY` | unset | web, worker, `sitesense mcp` | JSON file with the plugin policy: trusted keys, unsigned plugins, approved capabilities and origins, trusted plugins, limits. Unset: unsigned plugins are refused and none are trusted. An unreadable or invalid file loads no plugins. See [plugins.md](plugins.md). |
| `SITESENSE_API_KEY` | unset | `sitesense mcp` | API key the stdio MCP server acts as; see [mcp.md](mcp.md). |
| `SITESENSE_TEST_PG_URL` | unset | tests | Runs the database tests against a real PostgreSQL server; each test file gets its own database. |
| `SITESENSE_PG_BIN` | bundled binaries | `scripts/pg-test-server.ts` | Directory holding `initdb` and `postgres` for the local test server. |

Per-website crawl settings (page budget, depth, delay, recrawl interval, private-network opt-in) are stored in the database. Set them when adding the website in the web app. To change them later, pass `sitesense crawl` flags (`--max-pages`, `--max-depth`, `--delay-ms`, `--allow-private`), which save the new values. The web app has no edit form for them yet. Policy rules and budgets are edited under AutoPilot → Policies & budgets.

## Rotating the secret key

`sitesense secrets rotate` re-encrypts every stored credential (webhook signing secrets and integration credentials such as SMTP passwords) from the current key to a new one, in one database transaction. If any credential cannot be decrypted with the current key, nothing is changed and the command lists those records.

1. Stop SiteSense (web and workers). Running processes keep using the old key, and the embedded database allows only one process.
2. Take a backup: `sitesense backup before-rotation.jsonl.gz`.
3. Create a new key and put it in the environment. Do not pass keys as command-line flags; other users of the machine can see those.
   ```sh
   export SITESENSE_NEW_SECRET_KEY="$(sitesense secrets generate)"
   ```
4. Check first: `sitesense secrets rotate --dry-run` decrypts everything with the current key and changes nothing.
5. Rotate: `sitesense secrets rotate`. Add `--write-env` to also replace `SITESENSE_SECRET_KEY` in `./.env`. With `--write-env`, when `BETTER_AUTH_SECRET` is unset, it also adds `BETTER_AUTH_SECRET` with the sign-in secret derived from the old key, so nobody is signed out and two-factor secrets stay readable. Otherwise set `SITESENSE_SECRET_KEY` to the new key wherever SiteSense reads it (`.env`, systemd unit, compose file) yourself, and first set `BETTER_AUTH_SECRET` to the output of `sitesense secrets auth-secret` (run with the old key).
6. Start SiteSense and send a test webhook or email. Keep the old key until that works; with the backup from step 2 and the old key you can go back.

If the current key is lost, the stored credentials cannot be recovered: remove those webhooks and email connections and add them again.

## JavaScript rendering

| Variable | Meaning |
| --- | --- |
| `PLAYWRIGHT_BROWSERS_PATH` | Folder where Playwright's Chromium is installed. Set the same value for installing, the web app and workers. See [rendering.md](rendering.md). |
