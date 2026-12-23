# SiteSense container image: one image, run as either the web app or a worker (see compose.yaml).
# Build from the repository root:  docker build -f infrastructure/docker/Dockerfile -t sitesense .
#
# Status: written without a Docker host available; not yet built or run (see
# docs/autonomous-development/IMPLEMENTATION_MATRIX.md). CI builds it on every push.

FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /app
COPY . .
# tsx runs the CLI, worker and supervisor from TypeScript sources, so dev dependencies stay installed.
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @sitesense/web build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PNPM_HOME=/pnpm PATH=/pnpm:$PATH \
    SITESENSE_DATA_DIR=/var/lib/sitesense PORT=3000
RUN corepack enable \
 && groupadd --system sitesense && useradd --system --gid sitesense --home /var/lib/sitesense sitesense \
 && mkdir -p /var/lib/sitesense && chown sitesense:sitesense /var/lib/sitesense
WORKDIR /app
COPY --from=build --chown=root:root /app /app
# Next.js writes its cache under .next at runtime; everything else stays read-only to the app user.
RUN chown -R sitesense:sitesense /app/apps/web/.next
USER sitesense
EXPOSE 3000
VOLUME ["/var/lib/sitesense"]
# Default: the web app. Override with `worker`, `supervised` or `cli <command>` (see entrypoint.sh).
ENTRYPOINT ["sh", "/app/infrastructure/docker/entrypoint.sh"]
CMD ["web"]
