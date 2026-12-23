# Security review

Findings from development cycles. Severity uses the same scale as the audit (critical, high, medium, low).

| ID | Finding | Severity | Status |
|---|---|---|---|
| S-1 | A worker could overwrite another worker's job outcome after losing its lease, which could mark a crawl succeeded with stale data. | medium (integrity) | **fixed** in cycle 2 (lease fencing; test `leases and fencing`) |
| S-2 | CSP permits `'unsafe-inline'` scripts. | medium | open; needs nonce-based CSP through Next.js middleware |
| S-3 | Worker hostnames and PIDs are visible on Health & recovery. | low | mitigated: shown to owners and admins only |
| S-4 | The test PostgreSQL server uses `trust` auth. | info | acceptable: it binds 127.0.0.1 only, is dev-only and is never started by the app |
| S-5 | The login rate limiter is in-memory per process. | low | open: with several web replicas, limits are per replica; move it to the database |
| S-6 | No automated tests for API scope enforcement. | medium | open (roadmap item 7) |

Checks that held this cycle:
- Every new repository function filters on workspace, except the global worker and lease tables.
- The migration adds no secrets.
- No credentials are written to logs; worker ids contain only hostname and PID.
