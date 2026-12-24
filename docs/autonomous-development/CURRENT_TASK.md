# Current task

**Phase E3, cycle 35: remediation reliability (site-level check after apply), handlers' bookkeeping on ctx.fenced (known issue 34), persistent previews**

Cycle 34 (2026-12-23, user request) replaced SiteSense's own sign-in with Better Auth 1.7 inside SiteSense: email and password (legacy hashes kept), passkeys, TOTP two-factor with backup codes, optional Google/GitHub sign-in for existing users only, optional Cloudflare Turnstile, members added by administrators (no self-registration), Neon-ready PostgreSQL TLS settings and a Neon migration runbook (docs/authentication.md). The user deploys it themselves; the live deployment was not touched. Open items from it: KNOWN_ISSUES 39 to 41.

Phase E3 was planned as cycle 34 and moves to cycle 35 unchanged. Phase E2 is done: cycles 31 to 33 isolated untrusted plugins (adversarial escape tests on Windows and Linux), persisted their decisions and health (app panel, `GET /api/v1/plugins`), added the signing CLI, moved the Docker image to Node.js 26 and added re-enable across processes. Next (E3): after a remediation is applied, crawl the site and compare with the previous crawl so fixes cannot break unrelated pages; move remaining job bookkeeping onto `ctx.fenced`; previews that survive worker restarts.
