# Session handoff

Read this first in a new session. Never rely on memory of a previous session; the repository is the state.

## Phase E (started 2026-12-23)

Cycle 34 replaced sign-in with Better Auth (`packages/auth`, `/api/auth/[...all]`, docs/authentication.md). Tests: `tests/auth.test.ts` (every method against local mocks: `tests/fixtures/auth-mocks.ts` for OAuth and siteverify, `tests/fixtures/webauthn.ts` software authenticator and TOTP), `tests/users-cli.test.ts`, `tests/pg-tls.test.ts` (needs `SITESENSE_PG_BIN`). Migration 0019 moves password hashes to `auth_accounts` and drops `sessions`.

Phase E1 (production verification) is in progress; see MASTER_ROADMAP.md, "Phase E", and CURRENT_TASK.md. Cycle 27 verified PostgreSQL upgrades from every schema version, concurrent migrations (fixed a start-up race) and backup/restore integrity. Cycle 28 verified the Execution Fabric with real worker processes (contention, SIGKILL, stalled workers) and added fenced writes (`ctx.fenced`). Cycle 29 added the rendering Docker image and systemd checks to CI and fixed two unit defects. Cycle 30 drove MCP from a separate client process (`scripts/e2e-mcp.ts --url <running server>`, needs DATABASE_URL on PostgreSQL) and email from a worker process; E1 is done. Cycle 31 (E2) isolated untrusted plugins (docs/plugins.md, SECURITY_REVIEW S-32, `tests/plugin-isolation.test.ts`). Cycle 32 persisted plugin decisions and health (`plugin_status`, app panel, `GET /api/v1/plugins`) and added the `sitesense plugins` CLI. Cycle 33 moved the Docker image to Node.js 26 (pnpm via npm: no corepack in 25+) and added cross-process re-enable; E2 is done. For PostgreSQL tests locally: `SITESENSE_PG_BIN=<short-path copy>/bin pnpm tsx scripts/pg-test-server.ts --port 54329`, then `SITESENSE_TEST_PG_URL=postgres://sitesense@127.0.0.1:54329/sitesense_test`. Local systemd checks: `wsl -d Ubuntu-24.04 -- bash <repo as /mnt/c/...>/infrastructure/systemd/verify.sh --node /usr/bin/true` (WSL has no Node.js).

## Status at the end of Phase D (2026-12-23)

Phase D (roadmap 19 to 22) is done as far as credentials allow; see CURRENT_STATE.md, "Whole-project status". In short:
- **Works and verified locally**: crawl, audit, rendering, duplicates, competitors, AnswerSense, ConversionPilot, AutoPilot and the Execution Fabric, webhooks and email, REST API, MCP server, plugin SDK, adapters and remediation on local static and Next.js projects, static Digital Twin previews.
- **Mock-verified only**: Search Console, KeywordBrain and RankSense, the Anthropic provider and ContentForge, Mastodon publishing, GitHub, Discord and Telegram, WordPress.
- **Unverified**: systemd units, the rendering Docker variant, remediation on a real deployed site, MCP with a third-party client.
- **Needs credentials**: listed in NEXT_ACTIONS.md.

## Resume procedure

1. The remote is `origin` = https://github.com/foulfoxhacks/sitesense (private). Push `dev/adp` after each validated commit. Run `git status`, `git log --oneline -5` and `git branch`. Development happens on `dev/adp`; `master` holds the baseline.
2. Read CURRENT_STATE.md, CURRENT_TASK.md, NEXT_ACTIONS.md and KNOWN_ISSUES.md.
3. Re-establish the baseline before changing anything: `pnpm install`, `pnpm typecheck`, `pnpm test`. If anything fails, that is the first task.
4. For database work, also run the PostgreSQL suite (TEST_HISTORY.md has the commands).
5. Continue with CURRENT_TASK.md. When it is done: update COMPLETED_WORK, TEST_HISTORY, IMPLEMENTATION_MATRIX, CURRENT_STATE, CURRENT_TASK and NEXT_ACTIONS, then commit.

## Environment notes (this development machine)

- Windows, Node 26, pnpm 11. The checkout path exceeds MAX_PATH, so:
  - `ESBUILD_BINARY_PATH` must point to a short-path copy of `esbuild.exe` for tsx and drizzle-kit.
  - `SITESENSE_PG_BIN` must point to a short-path copy of the PostgreSQL `bin` folder from `node_modules/.pnpm/@embedded-postgres+windows-x64*/.../native`.
- Docker and systemd are not available here.
- `pnpm test` / `pnpm vitest` run Vitest with **Node.js 24.22** (nvm's node is first on pnpm's PATH), while `node` in Git Bash is **26.13.1** (`C:/Program Files/nodejs`). Plugin isolation behaves differently (network denial is native only on 25+), so run `node node_modules/vitest/vitest.mjs run tests/plugin-isolation.test.ts` too.
- Files freshly written and executed at once sometimes run as if empty (no output, exit 0) on this machine; rerun before concluding anything.
- JavaScript rendering: Chromium (Playwright headless shell 161.0.8219.4) was installed on 2026-12-23 into the session scratchpad: `PLAYWRIGHT_BROWSERS_PATH=C:/Users/<user>/AppData/Local/Temp/claude/s/248974383903/scratchpad/pw-browsers`. That folder may be gone in a new session. Reinstall with `cd packages/renderer && PLAYWRIGHT_BROWSERS_PATH=<short folder> node node_modules/playwright-core/cli.js install --only-shell chromium` (the user approved this download). Run the browser tests with `SITESENSE_TEST_RENDER=1` and the same `PLAYWRIGHT_BROWSERS_PATH`.
- New migration: change `packages/database/src/schema.ts`, then run `tsx scripts/generate-migration.ts <name>`. This writes SQL, a snapshot and `migrations.generated.ts`. Add new tables to `BACKUP_TABLES` or `BACKUP_EXCLUDED`; a test enforces it.

## Rules carried forward

- Never claim a capability that is not connected and verified. Update `apps/web/lib/capabilities.ts` and docs/capability-matrix.md together.
- External actions (publishing, messages, purchases, deployments, production data) need the user's approval: prepare them and keep working on other tasks.
- Do not weaken tests to make them pass.
