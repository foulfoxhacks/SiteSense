# Security model and agent policy

## Accounts and sessions

- Sign-in runs on Better Auth inside SiteSense: email and password, passkeys, two-factor (TOTP and backup codes), and optionally Google, GitHub and Cloudflare Turnstile. There is no self-registration, and Google/GitHub only sign in existing users with a confirmed, matching email. See [authentication.md](authentication.md).
- Passwords are hashed with scrypt and must be 10 to 256 characters. Password sign-in is rate-limited to 8 attempts per 15 minutes per address and email, and 30 per 15 minutes per email from all addresses. It does the same amount of work for unknown users.
- Session tokens are random and stored in `auth_sessions`; the cookie carries the token with an HMAC signature. Sessions expire after 7 days (extended daily while used). Cookies are `HttpOnly` and `SameSite=Lax`, and `Secure` over HTTPS. Password resets, disabling a user and removing a member end their sessions.
- Roles are owner, admin, editor and viewer. Each permission check happens on the server, per workspace.

## API keys

- A key is shown once. Only its hash is stored. Keys carry explicit scopes and can be revoked.
- A key can never hold `policy.manage` or `user.manage`, whatever scopes are requested.
- Requests are limited to 120 per minute per key.
- Requests with an unknown or revoked key are limited to 30 per 10 minutes per client address (after that the address gets `429` without its key being looked up) and 1000 per 10 minutes from all addresses together.

## Rate limits and client addresses

All limits are counted in the database, so they hold however many web processes run. The client address is the last `X-Forwarded-For` entry. Run SiteSense behind a reverse proxy that sets that header (for example nginx with `proxy_set_header X-Forwarded-For $remote_addr;`). Without a proxy, clients can send their own `X-Forwarded-For` and pick their address; the per-email and all-address limits still apply.

## Agents and policy

- Agents act only through the typed operation registry. An unknown operation becomes `unsupported` and never runs.
- Agents can never change policy rules, autonomy or roles.
- Rule evaluation: the most specific matching rule wins. At equal specificity, deny beats require-approval, which beats allow. Risk above the workspace cap requires approval, and critical risk always does.
- Budgets (pages crawled, API calls and so on) are taken atomically before work starts. A spent budget stops the action.
- Crawls, audits and the other analysis operations only read websites and write SiteSense's own records. Two features change things outside SiteSense: **remediation** applies edits to a connected website (with a snapshot, verification and rollback; see [remediation.md](remediation.md)) and **Publish** posts to connected accounts. Both need a person's approval by default (owners and admins; API keys and agents can never approve). An owner or admin can add a policy rule that lets remediations apply without review, and the daily `remediations` budget is 0 until an admin raises it.

## MCP and plugins

The MCP server (`/api/mcp`, `sitesense mcp`) accepts API keys only, checks the key's scopes on every call, audits every call, and has no tool that approves, applies or publishes. Plugins from `SITESENSE_PLUGIN_DIR` run isolated by default: a separate Node.js process under the permission model (own folder read-only, no writes, processes, workers, addons, environment or, on Node.js 25+, network), with capabilities the policy approves, signature or hash checks, limits and auto-disable. This is not an operating-system sandbox; see "What isolation does not cover" in [plugins.md](plugins.md). Plugins an administrator marks trusted run in-process with full server privileges. See [mcp.md](mcp.md) and [plugins.md](plugins.md).

## Outbound requests (SSRF)

Every outbound request (crawls, webhooks, email and Mastodon connections, plugins, rendering) resolves DNS first and refuses any address that is not public unicast: private, loopback, link-local, CGNAT, multicast, broadcast, cloud-metadata, IPv6 unique-local, and IPv6 forms that embed or tunnel to such an address (IPv4-mapped in dotted or hex form, IPv4-compatible, NAT64, 6to4, Teredo). Ports other than 80, 443 and unprivileged ports are refused, as are well-known database and orchestration ports. The connection is made to the address that was checked (no second DNS lookup, so DNS rebinding cannot redirect it), and every redirect hop is checked again. A private target needs two things: the per-object opt-in (`allowPrivateNetwork`, which a workspace administrator sets) and the server-wide `SITESENSE_ALLOW_PRIVATE_NETWORK=1`, which only the operator can set; without the latter the opt-in has no effect and the UI says so. Exceptions that are not workspace configuration: the instance sign-in email sender (`SITESENSE_SMTP_URL`) and the preview twin's crawl of SiteSense's own local preview server.

## Crawling etiquette

robots.txt is always honoured. A robots.txt that returns 5xx is treated as disallowing everything. The crawler sends the identifying user agent `SiteSenseBot/0.1`, observes crawl-delay and per-host rate limits, and never tries to get around anti-bot controls.

## Secrets and data

- Integration credentials are encrypted with AES-256-GCM using `SITESENSE_SECRET_KEY`.
- Log lines are redacted: values after names such as `token`, `password`, `secret` or `authorization`, and strings shaped like SiteSense API keys, are replaced with `[REDACTED]`.
- CSV exports neutralise spreadsheet formula injection.
- Every page gets a Content-Security-Policy with a fresh random nonce per request: only scripts and styles carrying that nonce (Next.js adds it to its own) and files from SiteSense's own origin load. Inline scripts, inline event handlers, `javascript:` links and `style` attributes are blocked. Framing is refused (`frame-ancestors 'none'`), `object-src` is `'none'`, and `base-uri` and `form-action` are limited to SiteSense. API responses get a policy that allows nothing. Development mode (`next dev`) relaxes this for React's dev tools; production does not. `nosniff` and a referrer policy are also sent.
- If you put a proxy or CDN in front of SiteSense, do not let it cache pages: each response's nonce is single-use, and the pages are per-user anyway.
