# Install and operate

## Requirements

- Node.js 22 or newer and pnpm 9 or newer.
- Optional: PostgreSQL (tested with 17.12; see [known limitations](known-limitations.md)). Without it, SiteSense uses embedded PGlite. PGlite is a single-process database: the web app runs the job worker inside itself, and only one SiteSense process can open the data directory at a time. A `db.lock` file holds the owning PID, and a stale lock is detected and replaced.

## Single machine (embedded database)

```sh
pnpm install
pnpm sitesense init
pnpm --filter @sitesense/web build
pnpm sitesense start
```

`init` does the following:

1. Creates the data directory (`SITESENSE_DATA_DIR`, default `./.sitesense-data`).
2. If `SITESENSE_SECRET_KEY` is not set, generates one and appends it to `.env`. Back this key up: encrypted integration credentials cannot be recovered without it.
3. Applies migrations.
4. Creates the first administrator and workspace, and optionally a website.

For scripted installs, pass `--non-interactive --email --password --name --org --workspace --url`.

`start` runs the recovery supervisor (`apps/recovery`). The supervisor:

- starts `next start`, or `next dev` when there is no build or `--dev` is passed;
- probes `/api/health`;
- restarts the process with backoff when it fails;
- opens a circuit breaker after repeated failures;
- records incidents in `<data dir>/recovery/incidents.jsonl`.

`sitesense status` and the Health & recovery page both show these incidents.

Run `sitesense doctor` at any time to check the Node version, secret key, database, migrations, data directory and queue.

## PostgreSQL

```sh
export DATABASE_URL=postgres://sitesense:secret@localhost:5432/sitesense
pnpm sitesense init
pnpm sitesense start      # supervises web and a separate worker process
```

With PostgreSQL the worker (`apps/worker`) runs as its own process, and you can run several. The Health & recovery page lists them, and owners and admins see each worker's state.

- Each job runs on one worker at a time, under a lease. A crashed worker's job moves to another worker once the lease expires.
- Results from a worker that lost its lease are discarded.
- Two actions on the same website never run at the same time.
- Only one worker runs the AutoPilot scheduler.

Set `WORKER_HEALTH_PORT` to expose each worker's liveness over HTTP.

## Backups

```sh
pnpm sitesense backup backups/2026-12-23.ssbk
pnpm sitesense restore backups/2026-12-23.ssbk            # into an empty database
pnpm sitesense restore backups/2026-12-23.ssbk --force    # replace existing contents
```

A backup is a logical dump: gzip-compressed JSON lines covering every table in foreign-key order, stamped with the schema version. A restore refuses a backup from a different schema version. With the embedded database, stop SiteSense first, because the data directory is single-process.

## Password reset

```sh
pnpm sitesense users reset-password admin@example.com
```

This sets a new password (at least 10 characters) and signs out all of that user's sessions.

## Running under systemd or Docker

The `infrastructure/` folder has no unit files or Dockerfiles yet; see [known limitations](known-limitations.md). A minimal systemd unit runs `node --import tsx packages/cli/src/bin.ts start` from the checkout as an unprivileged user, with `SITESENSE_DATA_DIR` and `SITESENSE_SECRET_KEY` in an `EnvironmentFile`.

## Windows: long paths

On Windows, the checkout path can exceed 260 characters (MAX_PATH), for example under `AppData\Local\...`. Node then cannot start esbuild, so tsx and drizzle-kit fail with `spawn ... ENOENT`. Fix it in either of these ways:

- move the checkout to a short path such as `C:\src\sitesense`, or
- copy `node_modules/@esbuild/win32-x64/esbuild.exe` to a short path and set `ESBUILD_BINARY_PATH` to that copy.

TypeScript 7's native compiler also fails on such paths. The repository therefore pins TypeScript 6.
