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
2. If `SITESENSE_SECRET_KEY` is not set, generates one and appends it to `.env`. Back this key up: encrypted integration credentials cannot be recovered without it. If `DATABASE_URL` is not set, appends `SITESENSE_EMBEDDED_DB=1`, which records that this install uses the embedded database (in production mode SiteSense otherwise refuses to start without `DATABASE_URL`; existing embedded installs add that line once).
3. Applies migrations.
4. Creates the first administrator and workspace, and optionally a website.

For scripted installs, pass `--non-interactive --email --password --name --org --workspace --url`.

`start` runs the recovery supervisor (`apps/recovery`). The supervisor:

- starts `next start` (it refuses to start without a production build; `--dev` runs `next dev`);
- probes `/api/health`;
- restarts the process with backoff when it fails;
- waits for a replaced process to exit (SIGKILL after 10 s) before starting the new one, so the port and lock are free;
- opens a circuit breaker after repeated failures, then stops everything and exits non-zero, so systemd (`Restart=on-failure`) or the container runtime restarts SiteSense as a whole;
- records incidents in `<data dir>/recovery/incidents.jsonl` (rotated to `incidents.jsonl.1` past 5 MB; each incident keeps its first and latest 100 observations).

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

## Reverse proxy

Put SiteSense behind a reverse proxy (nginx, Caddy, Traefik) for TLS. Rate limits key on the client address in the last `X-Forwarded-For` entry, so make the proxy set it, for example `proxy_set_header X-Forwarded-For $remote_addr;` in nginx. See [security.md](security.md#rate-limits-and-client-addresses).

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

## JavaScript rendering (optional)

Rendering needs Chromium. See [rendering.md](rendering.md#installing-chromium): install it with Playwright's installer and set `PLAYWRIGHT_BROWSERS_PATH` for the web app and workers.

## Docker

> CI builds this image and smoke-tests the compose stack on every push: PostgreSQL, web and a worker come up healthy.

```sh
cp infrastructure/docker/.env.example infrastructure/docker/.env   # set POSTGRES_PASSWORD and SITESENSE_SECRET_KEY
docker compose -f infrastructure/docker/compose.yaml up -d --build
# open http://localhost:3000/setup to create the first administrator
docker compose -f infrastructure/docker/compose.yaml up -d --scale worker=3
```

The compose stack runs PostgreSQL 17, the web app (which applies migrations) and workers that start once the web app is healthy. One image serves every role; its entrypoint takes `web`, `worker`, `supervised` (the recovery supervisor in one container) or `cli <command>`, for example `docker compose exec web sh /app/infrastructure/docker/entrypoint.sh cli backup /var/lib/sitesense/backup.ssbk`.


The image has no browser, so JavaScript rendering reports "not installed". To include Chromium, build with `--build-arg SITESENSE_RENDERING=1`. This adds the headless shell (about 141 MiB download) and its system libraries. CI builds both variants; in each it runs `scripts/render-smoke.ts`, which crawls a page whose title and one link exist only after its script runs (the rendering image must render them; the default image must report rendering unavailable and still crawl).

## systemd

> **Checked, not yet run.** The units pass `systemd-analyze verify` and stay under an exposure score of 4.5 in `systemd-analyze security` (systemd 255 on Ubuntu 24.04, locally under WSL and in CI). They have not yet been installed and started on a host.

See [infrastructure/systemd/README.md](../infrastructure/systemd/README.md). `sitesense.service` runs the recovery supervisor, which runs the web app and, on PostgreSQL, a worker. `sitesense-worker@.service` adds more workers (instances 1 to 9 get liveness ports 9461 to 9469). Both units run as an unprivileged user without capabilities, with filesystem, kernel and network-family restrictions and `UMask=0027`. `ExecStart` uses the bare name `node`, which systemd looks up in `/usr/local/bin` and `/usr/bin`. Run `infrastructure/systemd/verify.sh` after editing a unit.

## Windows: long paths

On Windows, the checkout path can exceed 260 characters (MAX_PATH), for example under `AppData\Local\...`. Node then cannot start esbuild, so tsx and drizzle-kit fail with `spawn ... ENOENT`. Fix it in either of these ways:

- move the checkout to a short path such as `C:\src\sitesense`, or
- copy `node_modules/@esbuild/win32-x64/esbuild.exe` to a short path and set `ESBUILD_BINARY_PATH` to that copy.

TypeScript 7's native compiler also fails on such paths. The repository therefore pins TypeScript 6.
