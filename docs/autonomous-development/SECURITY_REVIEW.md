# Security review

Findings from development cycles. Severity uses the same scale as the audit (critical, high, medium, low).

| ID | Finding | Severity | Status |
|---|---|---|---|
| S-1 | A worker could overwrite another worker's job outcome after losing its lease, which could mark a crawl succeeded with stale data. | medium (integrity) | **fixed** in cycle 2 (lease fencing; test `leases and fencing`) |
| S-2 | CSP permits `'unsafe-inline'` scripts. | medium | open; needs nonce-based CSP through Next.js middleware |
| S-3 | Worker hostnames and PIDs are visible on Health & recovery. | low | mitigated: shown to owners and admins only |
| S-4 | The test PostgreSQL server uses `trust` auth. | info | acceptable: it binds 127.0.0.1 only, is dev-only and is never started by the app |
| S-5 | The login rate limiter is in-memory per process. | low | open: with several web replicas, limits are per replica; move it to the database |
| S-6 | No automated tests for API scope enforcement. | medium | **fixed** in cycle 6: `apps/web/test/api.test.ts` covers 401/403/404/429, isolation, CSV formula safety, and checks each endpoint's documented scope against the scope it enforces. A deliberately removed scope check made 2 tests fail. |
| S-10 | API keys are not tied to their creator's current role. A key keeps its scopes if its creator later loses access. | medium (latent) | open: this build cannot remove or demote members, so it cannot happen yet. Before member management ships, revoke a user's keys on removal and cap key scopes by the creator's current role on each request. |
| S-11 | Requests with invalid API keys are not rate limited (only valid keys are). | low | open: keys have 192 bits of entropy, so guessing is infeasible; the cost is one indexed lookup per request. Add a per-IP limit for 401s with the shared limiter (S-5). |
| S-7 | Webhook URLs are attacker-influenced outbound requests (SSRF). | high if unchecked | **mitigated**: public-address check when saving and again on every send; redirects refused; private networks only by explicit opt-in, which only owners and admins can set and is audited and shown in the list. Residual: DNS rebinding between the check and the connection (same as the crawler). |
| S-8 | Webhook secrets at rest. | medium | **mitigated**: AES-256-GCM with SITESENSE_SECRET_KEY; never returned by list queries (test asserts it); shown once. Changing SITESENSE_SECRET_KEY makes stored secrets unreadable (known issue 9). |
| S-9 | Replay of signed webhooks. | low | mitigated: timestamp in the signed string; `verifyWebhookSignature` rejects anything older than 5 minutes; a delivery id is included for deduplication. |

Checks that held in cycle 4:
- Test payloads carry the user id, not the email address.
- Webhook server actions require `integration.manage` (owner/admin) and record audit events.
- Delivery errors stored for display are capped at 1000 characters and contain no secrets.

Checks that held in cycle 2:
- Every new repository function filters on workspace, except the global worker and lease tables.
- The migration adds no secrets.
- No credentials are written to logs; worker ids contain only hostname and PID.
