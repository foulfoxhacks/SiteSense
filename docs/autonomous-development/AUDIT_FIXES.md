# Audit fixes (branch `audit-fixes`, from 75c2c54)

One commit per finding. Each fix has a regression test and a mutation check: the fix was reverted (or
replaced by the old behaviour), the new test was run and seen to fail, and the fix was restored.
"Verification level" says how far the fix was exercised: **unit** (functions), **integration** (real
sockets / database / HTTP handler in-process), **not run** (documentation or deployment files that no
test executes).

Full suite: `pnpm typecheck` and `pnpm test` after every fix. On this Windows machine, with other
sessions running their suites at the same time, the CLI child-process tests (`tests/users-cli.test.ts`,
`tests/plugins-cli.test.ts`, `tests/worker-entry.test.ts`) sometimes exceed their timeouts; they were
re-run on their own when that happened and passed (users-cli alone takes ~76 s). Runs used
`--maxWorkers=6` to reduce that contention.

## H1. SSRF guard missed IPv6 encodings of private IPv4; no port policy

- **Finding (confirmed):** `new URL("http://[::ffff:127.0.0.1]/").hostname` is `[::ffff:7f00:1]`; the
  regex only knew the dotted form, so the guard let it through. IPv4-compatible (`::7f00:1`), NAT64 with
  private v4, 6to4 (`2002:7f00:1::`), Teredo were also accepted. The docstring promised a
  "standard-looking port" but no port was checked.
- **Fix:** `packages/core/src/url.ts`. IPv6 literals are expanded to their eight groups (brackets and
  zone ids stripped). Embedded IPv4 (mapped `::ffff:0:0/96`, SIIT `::ffff:0:0:0/96`, NAT64
  `64:ff9b::/96`, 6to4 `2002::/16`) is judged by a `net.BlockList` of non-public IPv4 ranges (which
  includes `0.0.0.0/8`, multicast and `240/4` with broadcast). `::/96` (unspecified, loopback,
  IPv4-compatible), anything outside `2000::/3`, `2001::/23` (Teredo, benchmarking, ORCHID) and the
  documentation ranges are non-public. Port policy (`isAllowedPort`): scheme default, 80, 443, or any
  port >= 1024 except well-known database / orchestration / cache ports (Docker 2375/2376, etcd, MySQL,
  PostgreSQL, CouchDB, Redis, Kubernetes API/kubelet, Consul, Elasticsearch, memcached, MongoDB).
  Privileged ports (22, 25, ...) are refused. The check runs after the address check (so a private
  target still reports "non-public address") and is skipped under the explicit private-network opt-in,
  which is how the local fixture servers on high ports keep working.
- **Tests:** `packages/core/test/url.test.ts` › "SSRF guard: IPv6 encodings and ports (audit H1)" (6 tests).
- **Mutation:** original `url.ts` restored → 4 of the 6 new tests fail; fix restored → pass.
- **Verification:** unit.

## H2. DNS rebinding between the check and the connection

- **Finding (confirmed):** `safeFetch` called `assertPublicUrl` (resolves) and then `fetch()` (resolves
  again).
- **Fix:** `safeFetch` gives every hop its own undici `Agent` whose `connect.lookup` (`pinnedLookup`)
  answers only with the addresses that passed the check; DNS is not consulted again. SNI, certificate
  checks and the Host header still use the URL's host name. The Agent is closed gracefully after the
  response body is read. Same approach as SMTP (`resolvePublicHost` → connect to that address). Adds
  `undici@7.30.5` (already in the lockfile) to `@sitesense/core`; undici's own `fetch` is used with it
  so dispatcher and fetch versions match.
- **Tests:** `packages/core/test/url.test.ts` › "safeFetch connects only to the checked address (audit
  H2: DNS rebinding)": a rebinding resolver whose first answer per name is 127.0.0.1 (a real local
  server) and every later answer 10.255.255.1, on `.invalid` names the system resolver can never
  answer: the request and its redirect hop arrive, the resolver is called exactly once per hop, Host
  headers are the names. Plus `pinnedLookup` unit test and "private first, public later" refusal.
- **Mutation:** plain `fetch` without the pinned dispatcher → the rebinding test fails (the second
  resolution / system DNS is used); restored → pass.
- **Verification:** integration (real HTTP server, real sockets). Not exercised against a real
  rebinding DNS server or over TLS.

## H3. Silent PGlite fallback in production; env-file parsing

- **Finding (confirmed):** `defaultDatabaseUrl()` fell back to PGlite whenever `DATABASE_URL` was unset,
  including in production. The CLI's `.env` reader was a regex (no single quotes, no `export `), and the
  systemd README told people to `set -a; . sitesense.env`, which breaks on `&` in Neon URLs.
- **Fix:**
  - `packages/database/src/client.ts`: `defaultDatabaseUrl(env)` throws `DatabaseConfigError` when
    `NODE_ENV=production`, `DATABASE_URL` is unset or blank and `SITESENSE_EMBEDDED_DB` is not `1`.
  - `packages/cli/src/env-file.ts` (new): `--env-file <path>` / `SITESENSE_ENV_FILE` / `./.env`, parsed
    with Node's `util.parseEnv` after stripping `export `; an explicit missing file is an error; set
    variables win. `bin.ts` uses it for every command; `init` and `secrets rotate --write-env` write to
    the active file.
  - `init` writes `SITESENSE_EMBEDDED_DB=1` when it sets up the embedded database (no `DATABASE_URL`),
    so the default single-machine install keeps working under `next start`. Existing embedded installs
    must add that line once (documented in install.md).
  - `sitesense start` checks the rule up front (clear error instead of a restart loop); `doctor`
    reports a database-URL failure and warns when PGlite is used with `NODE_ENV=production`.
  - `infrastructure/systemd/README.md`: env template gains `SITESENSE_PUBLIC_URL` and an explicit
    database choice (`DATABASE_URL` or `SITESENSE_EMBEDDED_DB=1`); file is `root:sitesense 0640` (the
    old `0600` root-owned file was unreadable to the `sitesense` user the README ran `init` as); CLI
    commands use `--env-file`; warning about `set -a; .`.
  - Docker: the image sets `NODE_ENV=production`; compose always sets `DATABASE_URL`, so compose is
    unaffected. Single-container embedded use needs `-e SITESENSE_EMBEDDED_DB=1` (noted in
    `entrypoint.sh`). CI's Docker smoke scripts open `memory://` explicitly and CI's `next start` step
    sets `DATABASE_URL`: unaffected.
- **Tests:** `tests/env-config.test.ts` (5 tests).
- **Mutation:** guard disabled → "refuses a missing DATABASE_URL in production…" fails; old regex
  parser → "parses quotes, export, comments and & in URLs like dotenv" fails; restored → pass.
- **Verification:** unit for the guard and parser. The systemd README, Docker notes and the CLI wiring
  (`--env-file` through `main`) are not run by a test.

## M1. Per-email sign-in/reset buckets counted before the captcha

- **Finding (confirmed):** `handleAuthRequest` counted every rule, including the per-email buckets
  shared by all clients (`login-email` 30/15 min, `auth-email-to` 3/hour), before Better Auth's
  captcha plugin ran, so 30 requests with no Turnstile token locked a person's password sign-in, and 3
  locked their password reset, for everyone.
- **Fix:** `packages/auth/src/handler.ts`. Per-address rules are still counted first. Per-email
  (`emailOnly`) rules are checked without counting (`repo.rateLimitExceeded`) before the request, and
  counted after it only when the response is not a captcha rejection (Better Auth captcha codes
  `MISSING_RESPONSE`, `VERIFICATION_FAILED`, `UNKNOWN_ERROR`). Without Turnstile configured nothing is a
  captcha rejection, so behaviour there is as before (the per-email cap still exists, as it must when
  addresses can be forged).
- **Tests:** `tests/auth.test.ts` › Turnstile › "does not let requests without a solved captcha use up a
  person's per-email budget (audit M1)" and "still caps per-email attempts that solved the captcha".
  Existing rate-limit tests ("caps attempts per email across addresses", "allows 8 password attempts…")
  still pass unchanged.
- **Mutation:** original handler → the M1 test fails (429 after 30 failed-captcha attempts); restored → pass.
- **Verification:** integration (Better Auth handler, local siteverify mock, PGlite counters).

## M2. Sign-in emails through any workspace's SMTP; add-member revealed existing accounts

- **Finding (confirmed):** `createSmtpMailer` sent reset/verification links through
  `repo.smtpConnectionForUser` = the email connection of the user's oldest-membership workspace that had
  one. `addMemberAction` adds an existing account to a workspace without that person's consent. So an
  administrator of any workspace could add someone, point their own workspace's SMTP at a server they
  control, and read that person's password-reset link. The add-member answer also said whether the
  address already had an account.
- **Design chosen (simplest safe):** one instance-level sender from the environment,
  `SITESENSE_SMTP_URL` (`smtps://…:465`, `smtp://…:587` STARTTLS, or `smtp://127.0.0.1:25?security=none`
  for a local relay, which refuses credentials without TLS) plus `SITESENSE_SMTP_FROM`. Only the operator
  can set it. A "designated owner workspace" was not chosen: its administrators would still control the
  server. The instance sender is trusted to be on a private address (it is operator configuration).
- **Fix:** `packages/auth/src/mailer.ts` (`instanceSmtpFromEnv`, `createSmtpMailer({ env, tlsCa, log })`),
  `apps/web/lib/auth-server.ts`; `repo.smtpConnectionForUser` removed so nothing can route sign-in mail
  through a workspace again. Add-member: `apps/web/lib/member-notes.ts` builds one answer for new and
  existing accounts; "email confirmed" and the invitation email still only apply to new accounts and
  are described conditionally. Docs: authentication.md, configuration.md, the member form hint.
- **Upgrade note:** installs that relied on a workspace email connection for password resets must set
  `SITESENSE_SMTP_URL` / `SITESENSE_SMTP_FROM`; until then the login page says email is not set up.
- **Tests:** `tests/auth-mailer.test.ts` (4): mail goes to the instance sink and never to a workspace's
  connected SMTP sink; unset env → not configured and nothing sent even with a workspace connection;
  URL parsing/refusals; uniform add-member answer; the action uses it.
- **Mutation:** mailer falling back to the workspace connection + old member action → "uses
  SITESENSE_SMTP_URL, and never a workspace's email connection" and "the server action builds its
  answer only from addMemberNotes" fail; restored → pass.
- **Verification:** integration for the mailer (real SMTP sink over TCP, PGlite). The add-member
  server action itself is checked by source inspection plus the pure helper (no Next.js request
  context in the test suite).

## M3. API keys outlived and outranked their creator

- **Finding (confirmed):** `repo.verifyApiKey` only checked the hash and `revokedAt`. A key kept working
  after its creator was removed from the workspace, disabled, or demoted.
- **Fix:** `packages/database/src/repo.ts`. `verifyApiKey` looks up the creator's membership in the
  key's workspace and the user's `disabled` flag: no membership or disabled → null; scopes are
  intersected with `roleHas(currentRole, scope)` (null if none are left). Both the REST API
  (`apps/web/lib/api.ts`) and MCP (`packages/mcp/src/server.ts`) take scopes from the returned key, so
  both get the narrowed scopes. `removeMember` (same transaction) revokes the member's keys in that
  workspace; `setUserDisabled(…, true)` revokes all their keys (re-enabling does not revive them). Keys
  with no recorded creator (`createdBy` null: created by the system/CLI, or creator row deleted, which
  SiteSense has no code path for) keep their scopes — an existing test (`tests/database.test.ts`)
  relies on such keys.
- **Tests:** `tests/api-key-creator.test.ts` (3): role narrowing and refusal; disabled creator (refused
  by verification alone, then revoked for good via `setUserDisabled`); removed member (refused by
  verification alone, revoked via `removeMember`, other workspace's key untouched).
- **Mutation:** original `repo.ts` → all 3 fail; restored → pass.
- **Verification:** integration (PGlite).

## M4. Per-object "allow private network" opt-ins settable by any workspace administrator

- **Finding (confirmed):** websites, competitors, webhooks, email and Mastodon connections each carry an
  `allowPrivateNetwork` flag that any workspace admin can tick, which turned the SSRF guard off for
  that object.
- **Fix:** instance switch `SITESENSE_ALLOW_PRIVATE_NETWORK` (default off), enforced in the guard
  itself: `privateNetworkAllowed(opts)` in `packages/core/src/url.ts` is used by `resolvePublicHost` and
  the port check, so `assertPublicUrl`, `safeFetch` (crawler, renderer, webhooks, plugins, Mastodon,
  adapters) and SMTP (`packages/core/src/smtp.ts`) all obey it, whoever calls them. Exceptions, both
  code/operator-level rather than workspace configuration: `operatorConfigured: true` (the M2 instance
  mail sender) and a caller-supplied `fetchImpl` transport (only the preview twin's `confinedFetch`
  today, which can only reach SiteSense's own local preview server — kept so `twin.ts`, owned by
  another session, keeps working). Mastodon's "http for a private instance" relaxation also needs the
  switch. UI: server actions refuse new opt-ins while the switch is off (clear message), list badges say
  "private network requested (off on this server, so it has no effect)", form labels name the switch.
  Test runs and the e2e/smoke harnesses set the switch (vitest `test.env`, scripts, fabric worker env)
  because their fixture servers are on 127.0.0.1.
- **Follow-ups for other sessions (not edited here):** `packages/adapters/src/wordpress.ts`
  `wordpressSiteUrl` still accepts `http:` when the connection's `allowPrivateNetwork` is set (the
  request itself is still refused by the guard for private addresses, but a public http WordPress
  would get the Application Password over http): it should use
  `privateNetworkAllowed({ allowPrivateNetwork })` from `@sitesense/core`. `packages/autopilot/src/twin.ts`
  should pass `operatorConfigured: true` explicitly, after which the `fetchImpl` exception in
  `safeFetch` can be removed.
- **Tests:** `packages/core/test/url.test.ts` › "instance switch for private-network opt-ins (audit
  M4)" (2): with the switch unset or `0`, opt-ins are refused by `assertPublicUrl`, `resolvePublicHost`,
  `safeFetch` and `smtpVerify`; with `1` they work; `operatorConfigured` works without the switch but
  allows nothing without the opt-in.
- **Mutation:** `privateNetworkAllowed` ignoring the switch → the "off by default" test fails; restored → pass.
- **Verification:** unit/integration for the guard. UI badges and action refusals are not covered by a
  test (no Next.js request context in the suite); checked by typecheck only.

## M5. Recovery supervisor: relaunch races, no hand-over, unbounded incident log, silent `next dev`

- **Finding (confirmed):** a restart sent SIGTERM and launched the replacement immediately (SIGKILL 5 s
  later), so the new web process could hit EADDRINUSE / the PGlite lock; the half-open trial did the
  same. An open circuit kept the supervisor alive waiting, and `sitesense start` exited 0 whatever its
  child did, so systemd's `Restart=on-failure` never took over. `incidents.jsonl` got the whole
  incident appended on every observation, without a cap. `apps/recovery/src/index.ts` ran `next dev`
  whenever `.next/BUILD_ID` was missing, even with `SITESENSE_WEB_MODE=start`.
- **Fix:**
  - `apps/recovery/src/supervisor.ts`: `relaunch()` awaits `terminate()` (SIGTERM, SIGKILL after
    `stopGraceMs`, default 10 s; gives up waiting 5 s after SIGKILL) before `launch()`, for backoff
    restarts and the half-open trial; `stop()` uses the same. New `onCircuitOpen` hook: when set, an
    opening circuit records "handing over to the service manager" and calls it instead of scheduling
    a trial restart. Incidents keep their first and latest `maxIncidentEntries` (100) observations and
    actions; `incidents.jsonl` rotates to `incidents.jsonl.1` past `incidentLogMaxBytes` (5 MB), so at
    most ~10 MB on disk; write errors are logged instead of crashing the supervisor.
  - `apps/recovery/src/index.ts`: passes `onCircuitOpen` → stop children, exit 1. Web mode decided by
    `webModeFor()` (`apps/recovery/src/web-mode.ts`): `start` without a build is an error (exit 1),
    unknown values are errors, unset keeps the old dev convenience.
  - `packages/cli/src/bin.ts` `start`: exits with the supervisor's status (signal → 1).
  - `infrastructure/systemd/sitesense.service`: `Restart=on-failure` kept (now effective), `RestartSec`
    5 → 10 s, comment explains the hand-over. docs/install.md updated.
- **Tests:** `apps/recovery/test/supervisor.test.ts` (4 new): fake children that ignore SIGTERM — the
  replacement spawns only after the old one's exit, and SIGTERM then SIGKILL were sent; circuit
  hand-over (hook called, no half-open restart after the cooldown); incident trimming and rotation;
  `webModeFor` refuses `start` without a build. Existing supervisor tests unchanged and passing.
- **Mutation:** (a) not awaiting termination → "waits for the old process…" fails; (b) not calling
  the hook → "hands over…" fails; (c) no trim/rotation → "bounds incident growth" fails; (d) falling
  back to dev → "refuses SITESENSE_WEB_MODE=start…" fails. All restored → pass.
- **Verification:** unit/integration (real child processes and HTTP probes; fake children for the
  SIGTERM-ignoring case). Not verified: the index.ts process exit and `sitesense start` exit-code
  propagation under real systemd (no Linux host here).

## M6. `init` appended the secret key to `.env` with the default mode

- **Finding (confirmed):** `appendFileSync(".env", …)` created `.env` with the process umask (usually
  0644: world-readable) and left an existing file's mode alone. `secrets rotate --write-env` passed
  `mode: 0o600`, which only applies when the file is created.
- **Fix:** `packages/cli/src/env-file.ts` `appendToEnvFile` (creates with 0600; chmods an existing file
  to 0600 before appending) and `writeEnvFile` (chmod 0600, then write). `init` (secret key and
  `SITESENSE_EMBEDDED_DB`) and `secrets rotate --write-env` use them; `bin.ts` no longer imports
  `appendFileSync`. On Windows only the read-only bit exists, so the mode has no effect there.
- **Tests:** `tests/env-config.test.ts` › "env files with secrets are owner-only (audit M6)": an
  injected fs records `write … { mode: 0o600 }` / `chmod 0o600` before `append`; a POSIX-only test
  checks real file modes (skipped on this Windows machine, runs in CI on Linux); a source check that
  `bin.ts` writes env files only through the helpers.
- **Mutation:** helper without chmod/mode + original `bin.ts` → 2 tests fail; restored → pass.
- **Verification:** unit (fs calls). Real-mode check not run here (Windows); CI runs it on Linux.

## Low: `/api/health` details, `docs/security.md`, `robots.txt`

- **/api/health** (confirmed: returned database driver/latency, queue and worker counts and error text
  to anyone). Now anyone gets `{ ok }` with 200/503 (Docker, CI and uptime checks only use the status).
  Details go to signed-in users and to the recovery supervisor, which sends
  `x-sitesense-health-token` = HMAC-SHA256(SITESENSE_SECRET_KEY, "sitesense-health-probe")
  (`apps/web/lib/health.ts`, `apps/recovery/src/index.ts`, new `healthHeaders` on `ManagedProcess`).
  A loopback check was not used: in a Next.js route the only signals are headers, which a client can
  forge when there is no reverse proxy. The supervisor only needs `ok`, so it keeps working even
  without a secret key. Test: `apps/web/test/health.test.ts` (3). Mutation: always returning `checks`
  → "answers anyone with only { ok }" fails; restored → pass. Verification: integration (route
  handler on PGlite).
- **docs/security.md** "No operation changes a website" was false: remediation applies edits to
  connected websites and Publish posts to connected accounts. Rewritten, including that an
  owner/admin policy rule can let remediations apply without review and the daily budget starts at 0.
  (The SSRF paragraph was corrected in the M4 commit.) No test (documentation).
- **robots.txt**: `apps/web/app/robots.ts` serves `User-agent: * / Disallow: /`. Test:
  `apps/web/test/robots.test.ts`. Mutation: `disallow: ""` → fails; restored → pass. Verification:
  unit (metadata route function); not checked through a running Next.js server.
