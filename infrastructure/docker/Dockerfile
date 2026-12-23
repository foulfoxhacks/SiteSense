# SiteSense container image: one image, run as either the web app or a worker (see compose.yaml).
# Build from the repository root:  docker build -f infrastructure/docker/Dockerfile -t sitesense .
#
# Status: built and smoke-tested in CI on every push (no Docker host on the development machine): the default
# image with the compose stack, and the SITESENSE_RENDERING=1 variant rendering a page (scripts/render-smoke.ts).
#
# Node.js 26: its permission model denies network access by itself, so untrusted plugins run isolated
# without `allowWeakNetworkIsolation` (docs/plugins.md; checked in CI by scripts/plugin-smoke.ts).
# Node.js 25+ no longer bundles corepack, so pnpm is installed with npm at the version in package.json.

FROM node:26-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@11.23.0 && npm cache clean --force
WORKDIR /app
COPY . .
# tsx runs the CLI, worker and supervisor from TypeScript sources, so dev dependencies stay installed.
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @sitesense/web build

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PNPM_HOME=/pnpm PATH=/pnpm:$PATH \
    SITESENSE_DATA_DIR=/var/lib/sitesense PORT=3000
RUN npm install -g pnpm@11.23.0 && npm cache clean --force \
 && groupadd --system sitesense && useradd --system --gid sitesense --home /var/lib/sitesense sitesense \
 && mkdir -p /var/lib/sitesense && chown sitesense:sitesense /var/lib/sitesense
WORKDIR /app
COPY --from=build --chown=root:root /app /app
# Optional JavaScript rendering. Off by default, so the image stays small and has no browser:
# rendering then reports "not installed" and crawls parse pages as fetched. To include Chromium
# (headless shell, about 140 MB download plus system libraries):
#   docker build --build-arg SITESENSE_RENDERING=1 -f infrastructure/docker/Dockerfile -t sitesense .
ARG SITESENSE_RENDERING=0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/sitesense-pw-browsers
RUN if [ "$SITESENSE_RENDERING" = "1" ]; then \
      cd /app/packages/renderer && node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
      && rm -rf /var/lib/apt/lists/*; \
    fi
# Next.js writes its cache under .next at runtime; everything else stays read-only to the app user.
RUN chown -R sitesense:sitesense /app/apps/web/.next
USER sitesense
EXPOSE 3000
VOLUME ["/var/lib/sitesense"]
# Default: the web app. Override with `worker`, `supervised` or `cli <command>` (see entrypoint.sh).
ENTRYPOINT ["sh", "/app/infrastructure/docker/entrypoint.sh"]
CMD ["web"]
