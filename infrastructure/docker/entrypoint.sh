#!/bin/sh
# Container entrypoint.
#   web          Next.js app (applies migrations on start). Embedded worker only without PostgreSQL.
#   worker       standalone job worker (PostgreSQL only).
#   supervised   recovery supervisor running web (+ worker on PostgreSQL) in one container.
#   cli ...      any `sitesense` CLI command, e.g. `cli doctor`, `cli backup /var/lib/sitesense/b.ssbk`.
# The image runs with NODE_ENV=production: set DATABASE_URL, or SITESENSE_EMBEDDED_DB=1 to use the embedded
# database in the volume on purpose (one container only). Without either, the app refuses to start.
set -eu
cd /app
mode="${1:-web}"
[ "$#" -gt 0 ] && shift
case "$mode" in
  web)
    case "${DATABASE_URL:-}" in
      postgres*) export SITESENSE_EMBEDDED_WORKER="${SITESENSE_EMBEDDED_WORKER:-0}" ;;
      *) export SITESENSE_EMBEDDED_WORKER=1 ;;
    esac
    exec node apps/web/node_modules/next/dist/bin/next start apps/web -p "${PORT:-3000}" ;;
  worker)
    exec node --import tsx apps/worker/src/index.ts ;;
  supervised)
    exec node --import tsx packages/cli/src/bin.ts start "$@" ;;
  cli)
    exec node --import tsx packages/cli/src/bin.ts "$@" ;;
  *)
    echo "unknown mode '$mode' (web | worker | supervised | cli ...)" >&2
    exit 64 ;;
esac
