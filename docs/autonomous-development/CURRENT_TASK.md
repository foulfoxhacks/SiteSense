# Current task

**Cycle 3: packaging and CI** (roadmap item 3). Not started; selected as next.

Acceptance criteria:
- `infrastructure/docker/Dockerfile` (multi-stage, non-root, Node 22) and `compose.yaml` with web, worker and PostgreSQL, with health checks wired to `/api/health` and `WORKER_HEALTH_PORT`.
- `infrastructure/systemd/sitesense.service` and `sitesense-worker.service`, running as an unprivileged user with an `EnvironmentFile`.
- `.github/workflows/ci.yml`: install, typecheck, tests on PGlite, and tests on a PostgreSQL service container.
- Documentation in docs/install.md.
- Honest status: these files cannot be built or run on the current development machine (no Docker, no systemd). Mark them "implemented, unverified" until a CI run or a Linux host confirms them.
