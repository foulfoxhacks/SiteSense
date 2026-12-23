# Session handoff

Read this first in a new session. Never rely on memory of a previous session; the repository is the state.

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
- New migration: change `packages/database/src/schema.ts`, then run `tsx scripts/generate-migration.ts <name>`. This writes SQL, a snapshot and `migrations.generated.ts`. Add new tables to `BACKUP_TABLES` or `BACKUP_EXCLUDED`; a test enforces it.

## Rules carried forward

- Never claim a capability that is not connected and verified. Update `apps/web/lib/capabilities.ts` and docs/capability-matrix.md together.
- External actions (publishing, messages, purchases, deployments, production data) need the user's approval: prepare them and keep working on other tasks.
- Do not weaken tests to make them pass.
