# Security review

Findings from development cycles. Severity uses the same scale as the audit (critical, high, medium, low).

| ID | Finding | Severity | Status |
|---|---|---|---|
| S-1 | A worker could overwrite another worker's job outcome after losing its lease, which could mark a crawl succeeded with stale data. | medium (integrity) | **fixed** in cycle 2 (lease fencing; test `leases and fencing`) |
| S-2 | CSP permits `'unsafe-inline'` scripts. | medium | **fixed** (cycle 11): pages get a per-request nonce CSP from `proxy.ts` (`script-src 'self' 'nonce-…' 'strict-dynamic'`, `style-src 'self' 'nonce-…'`, `object-src 'none'`); no `'unsafe-inline'` in production. API routes and build assets get `default-src 'none'`. Development mode keeps `'unsafe-eval'` and inline styles for React's dev tooling. |
| S-3 | Worker hostnames and PIDs are visible on Health & recovery. | low | mitigated: shown to owners and admins only |
| S-4 | The test PostgreSQL server uses `trust` auth. | info | acceptable: it binds 127.0.0.1 only, is dev-only and is never started by the app |
| S-5 | The login rate limiter is in-memory per process. | low | **fixed** in cycle 8: all limits are counted in the database (`rate_limits`, atomic upsert); tests with two connections and 40 concurrent hits lose no count; a test where another "replica" used up a key's window gets 429. |
| S-6 | No automated tests for API scope enforcement. | medium | **fixed** in cycle 6: `apps/web/test/api.test.ts` covers 401/403/404/429, isolation, CSV formula safety, and checks each endpoint's documented scope against the scope it enforces. A deliberately removed scope check made 2 tests fail. |
| S-10 | API keys are not tied to their creator's current role. A key keeps its scopes if its creator later loses access. | medium (latent) | open: this build cannot remove or demote members, so it cannot happen yet. Before member management ships, revoke a user's keys on removal and cap key scopes by the creator's current role on each request. |
| S-11 | Requests with invalid API keys are not rate limited (only valid keys are). | low | **fixed** in cycle 8: 30 invalid keys per 10 minutes per address, then 429 before any key lookup; plus 1000 per 10 minutes from all addresses. Mutation checks: removing the pre-check, the all-address cap, or using the first X-Forwarded-For entry each fail a test. |
| S-15 | Client addresses come from `X-Forwarded-For`, which a client can set when SiteSense is exposed without a reverse proxy (Next.js fills the header only when it is absent). | low | mitigated: the last entry is used (the proxy's); limits that do not depend on the address (30 sign-ins per email, 1000 invalid keys overall) bound abuse; docs say to run behind a proxy that sets the header. Trade-off: the per-email limit lets someone lock an account out of sign-in for 15 minutes. |
| S-7 | Webhook URLs are attacker-influenced outbound requests (SSRF). | high if unchecked | **mitigated**: public-address check when saving and again on every send; redirects refused; private networks only by explicit opt-in, which only owners and admins can set and is audited and shown in the list. Residual: DNS rebinding between the check and the connection (same as the crawler). |
| S-8 | Webhook secrets at rest. | medium | **mitigated**: AES-256-GCM with SITESENSE_SECRET_KEY; never returned by list queries (test asserts it); shown once. Changing SITESENSE_SECRET_KEY without `sitesense secrets rotate` makes stored secrets unreadable; rotation exists since cycle 9. |
| S-12 | SMTP host is attacker-influenced (SSRF, credential theft through a downgrade). | high if unchecked | **mitigated** in cycle 7: host resolved and checked for public addresses when saving and again on every connection, and the client connects to the checked address (no DNS-rebinding window); private networks only by explicit opt-in. Passwords sent only over verified TLS; STARTTLS mode never falls back to plain text (test with a server offering AUTH but no STARTTLS: no AUTH sent; a mutation that allowed the fallback failed the test). |
| S-13 | Email header injection through notification titles. | medium if unchecked | **mitigated**: CR/LF in the subject become spaces; other header values with line breaks are refused; addresses are validated; non-ASCII is RFC 2047 encoded. Test plus a mutation check. |
| S-14 | SMTP passwords at rest. | medium | **mitigated**: AES-256-GCM in `integrations.credential_envelope`, never in `config` or list queries (tests assert it); erased on removal. Same key-rotation gap as S-8 (known issue 9). |
| S-9 | Replay of signed webhooks. | low | mitigated: timestamp in the signed string; `verifyWebhookSignature` rejects anything older than 5 minutes; a delivery id is included for deduplication. |

| S-16 | Competitor URLs are user-supplied outbound crawl targets (SSRF, crawling abuse). | high if unchecked | **mitigated** in cycle 13: public-address check when adding and on every request (the crawler's `safeFetch`); private networks only by owner/admin opt-in, audited; robots.txt cannot be disabled; page budget capped at 2,000 and charged to the workspace budget; 1 s default delay; external link checks off. |

| S-17 | Search Console OAuth: authorization code interception, login CSRF (attaching an attacker's Google account), token theft from the database, scope creep. | high if unchecked | **mitigated** in cycle 14: PKCE S256; `state` is 32 random bytes, stored only as a hash, single use, bound to user, workspace and provider, 10-minute TTL; redirect URI fixed from `SITESENSE_PUBLIC_URL`; tokens encrypted (AES-256-GCM) and never shown or logged; read-only scope required; callback answers only fixed result codes, with `no-store` and `no-referrer`; revoke calls Google and erases locally; only owners/admins (`integration.manage`) can connect. CSP `form-action` widened by exactly `https://accounts.google.com`. Residual: verified against a mock only. |

Checks that held in cycle 14:
- Search Console connections, syncs and rows filter on workspace (test: another workspace cannot sync the connection, choose its property or read its rows).
- Connecting, configuring and revoking write `integration.connect`, `integration.configure`, `integration.revoke` and `integration.revoke-remote` audit events.

Checks that held in cycle 13:
- Competitor and backlink queries filter on workspace (test: another workspace cannot read, find or delete them).
- Adding and removing competitors writes `competitor.create` / `competitor.delete` audit events.

Checks that held in cycle 11:
- Verified in the built app: a script, an inline event handler, a `javascript:` URL and a `style` attribute injected into a page were blocked; Next.js scripts carry the nonce; the nonce changes per request.
- `'strict-dynamic'` means scripts loaded by nonce'd scripts are trusted; host allow-lists are ignored by modern browsers. Next.js only loads its own chunks.

Checks that held in cycle 10:
- Quotas protect receivers and relays from floods caused by many notifications; they cannot be set by users (constants in code).
- `job_claims` holds only rate keys (provider and connection ids) and times; excluded from backups.

Checks that held in cycle 9:
- `secrets rotate` refuses keys given as command-line flags (visible in process lists); the new key comes only from `SITESENSE_NEW_SECRET_KEY` and is never printed (except by `secrets generate`, on request).
- Rotation is all-or-nothing: rows are locked `FOR UPDATE`, every envelope is decrypted before any write; a mutation that wrote before checking failed the test.
- Error output lists only table names and record ids, never secrets.

Checks that held in cycle 8:
- Rate-limit rows store only SHA-256 hashes of their names, so no email address or IP is kept (test asserts it).
- `rate_limits` is excluded from backups (runtime state).

Checks that held in cycle 7:
- Email server actions require `integration.manage` (owner/admin) and go through the audited lifecycle.
- SMTP error texts stored for display come from server replies and SiteSense's own messages, capped at 1000 characters; the AUTH command (which carries the password) is never put into an error.
- The test TLS key in `tests/fixtures/test-tls.ts` is a self-signed test-only key for localhost; it protects nothing.

Checks that held in cycle 4:
- Test payloads carry the user id, not the email address.
- Webhook server actions require `integration.manage` (owner/admin) and record audit events.
- Delivery errors stored for display are capped at 1000 characters and contain no secrets.

Checks that held in cycle 2:
- Every new repository function filters on workspace, except the global worker and lease tables.
- The migration adds no secrets.
- No credentials are written to logs; worker ids contain only hostname and PID.
| S-18 | RankSense and the scheduled Search Console sync: autonomous external API calls, notification content from third-party data. | low | **mitigated** in cycle 16: the scheduled sync is read-only, governed by a policy rule admins can change, rate-limited per connection (24/day) and budgeted (`api_calls`). Notifications hold query text from Search Console. Their text is rendered by React (escaped) and sent as JSON to webhooks. Rows are workspace-scoped, and the isolation tests cover them. |
| S-22 | ContentForge: prompt injection from crawled pages, unreviewed AI text, review integrity. | medium | **mitigated** in cycle 20. Crawled text is sent inside `<page>` delimiters; any `<page>` or `</page>` in it is removed, so it cannot close the block. The system prompt tells the model to ignore instructions in that material and not to invent facts (tests cover both). The model has no tools and its output is only stored as text, rendered by React with escaping. Drafts are never published or applied: there is no such code path, and a test checks the package exports none. Review requires `project.write`. Approve and discard are conditional updates on status "draft" within the workspace, so a draft is reviewed once and a concurrent second review fails (tested). An edit clears any approval. Every step is audit-logged. Residual: a crafted page can still steer the wording of a draft; the human review is the control for that. |
| S-21 | AI provider: API key handling, spending, prompt data, outbound destination. | high if unchecked | **mitigated** in cycle 19. **Key**: AES-256-GCM in the integrations store, never shown again or logged; tests assert it is absent from rows, audit events and the call log, and Remove erases it. **Spending**: every call is gated by two budgets that default to 0 and only `policy.manage` can raise; the worst case is reserved before sending, and failures that may have been billed keep their reservation. **Data**: prompts and outputs are not stored in `ai_calls`, only a SHA-256. **Destination**: fixed to api.anthropic.com unless the operator sets `SITESENSE_ANTHROPIC_BASE_URL` (shown on the page); a workspace cannot change it, so a workspace admin cannot redirect the key; redirects are refused (`redirect: "error"`). **Access**: only `integration.manage` can connect or send a test prompt. Residual: whoever controls the server environment controls where the key goes (inherent). |
| S-20 | ConversionPilot collection endpoint: a public, unauthenticated write endpoint called from other origins (abuse, storage exhaustion, cross-site data injection, privacy of visitors). | high if unchecked | **mitigated** in cycle 18. Bodies are capped at 2 KB, whether declared or streamed. Every field is validated against strict patterns: paths only, no query strings. Rate limits: 240 requests per minute per address and 3,000 events per minute per website, in the shared database limiter. Events are accepted only when `Origin` is one of the website's allowed origins, and CORS is answered only for that origin, without credentials. Disabled and unknown keys are refused. DNT/GPC and automated clients are dropped before any database work. Exposures are recomputed by the server, so a client cannot choose its variant. No IP or user agent is stored; the address is a hashed rate-limit key that expires. Retention deletes old events. Only owners/admins change tracking settings or purge; every change is audited. The site key is public by design and grants nothing but the right to send events from allowed origins. Residual: `Origin` can be forged by non-browser clients, so anyone can submit events within the rate limits (inherent to client-side analytics); the per-address limit relies on the reverse proxy's X-Forwarded-For (S-15). |
| S-19 | JavaScript rendering: a headless browser executes untrusted site scripts, which could reach internal services (SSRF, DNS rebinding through the browser's own resolver), open sockets, navigate elsewhere or exhaust resources. | high if unchecked | **mitigated** in cycle 17. All browser requests are intercepted and fetched by `safeFetch` with the crawler's private-address checks on every hop, so the browser does not resolve or connect by itself. The document comes from the already-fetched HTML. Navigations away, WebSockets and service workers are refused, and so are downloads, dialogs and methods other than GET/HEAD/POST. Each page has a fresh context and request, byte and time caps, and rendering is opt-in per website and budgeted. Tests: a page script's request to a loopback host is refused and never reaches it. Residual: Chromium itself must be kept up to date (it is pinned through `playwright-core`), and DNS is checked before the fetch rather than pinned, as for the crawler (S-4). |
