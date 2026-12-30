# Sign-in

SiteSense signs people in with [Better Auth](https://www.better-auth.com) (the open-source library, version 1.7, running inside the web app; not a hosted service). Users, sessions, linked accounts, passkeys and two-factor settings are tables in SiteSense's own database (`users`, `auth_sessions`, `auth_accounts`, `auth_verifications`, `auth_passkeys`, `auth_two_factors`), so they move with backups and work the same on the embedded database, PostgreSQL and hosted PostgreSQL such as Neon. The endpoints are under `/api/auth`.

| Method | On when | Notes |
|---|---|---|
| Email and password | always | Passwords are hashed with SiteSense's scrypt format, so hashes from before Better Auth keep working. 10 to 256 characters. |
| Passkeys | always (needs HTTPS, or `localhost`) | Added under **Account security** while signed in. The relying party ID is the host name of `SITESENSE_PUBLIC_URL`. User verification (PIN, fingerprint, face) is required, so a passkey counts as two factors. |
| Two-factor (TOTP and backup codes) | always, per user | Turned on under **Account security** with an authenticator app; 10 single-use backup codes are shown once. Turning it off needs the password. |
| Google | `SITESENSE_GOOGLE_AUTH_CLIENT_ID` and `..._SECRET` set | See [Google and GitHub](#google-and-github). |
| GitHub | `SITESENSE_GITHUB_AUTH_CLIENT_ID` and `..._SECRET` set | Same rules. |
| Cloudflare Turnstile | `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` set | Human check on password sign-in and on requests for reset or verification emails. |

The sign-in page shows only the methods that are configured.

## No self-registration

Nobody can create an account by signing in. Accounts are created only by:

- `/setup` (or `sitesense init`) for the first administrator, and only while there are no users;
- an owner or admin under **Settings → Members** (`/app/settings/members`), or `sitesense users add <email> --role <role>`.

Better Auth's sign-up endpoint is turned off, and a database hook refuses every user Better Auth would create, including from Google or GitHub. A session is refused to a disabled user and to a user who belongs to no workspace.

## Google and GitHub

Google and GitHub sign in **existing** users only. The rules:

- The provider must report the email as verified. SiteSense never creates a user for an unknown email.
- Signing in with a provider for the first time links it to the SiteSense user with the same email only if that SiteSense email is **confirmed**. It is confirmed when the user resets their password through an emailed link, clicks a verification email, links the provider explicitly while signed in, or an administrator ticks "email confirmed" when adding them (or `sitesense users add --confirmed-email`). The first administrator's email is not confirmed automatically.
- While signed in, a user can link Google or GitHub under **Account security**; the provider's email must be the same as theirs. Linking marks their email as confirmed.
- An invited user (added by an administrator with a confirmed email and no password) can sign in with Google or GitHub straight away.

This prevents an attacker from taking over an account by registering the victim's email with a provider before the victim confirms it.

Two-factor is asked after a **password** sign-in. Passkeys already need user verification. Google and GitHub sign-ins rely on the provider's own protection (require two-factor in your Google Workspace or GitHub organization if that matters to you).

### Creating the OAuth clients

Use a separate Google client from the one for Search Console (`SITESENSE_GOOGLE_CLIENT_ID`): sign-in needs only `openid email profile`, Search Console needs offline access to `webmasters.readonly`, and their redirect URIs and consent screens differ. Sharing one client would show the Search Console consent screen to everyone who signs in.

Redirect URIs, with `SITESENSE_PUBLIC_URL` as the start (for example `https://sitesense.example.com`):

- Google ([Google Cloud console](https://console.cloud.google.com/apis/credentials), OAuth client of type "Web application"): `<SITESENSE_PUBLIC_URL>/api/auth/callback/google`
- GitHub ([Developer settings → OAuth Apps](https://github.com/settings/developers)): Authorization callback URL `<SITESENSE_PUBLIC_URL>/api/auth/callback/github`. A GitHub App (client ID starting `Iv`) also works: set the same callback URL, and under Permissions → Account permissions give it **Email addresses: Read-only**. GitHub Apps ignore OAuth scopes, so without that permission SiteSense cannot see a verified email and refuses the sign-in.

## Turnstile

Create a widget in the Cloudflare dashboard (Turnstile → Add widget) for the host name of `SITESENSE_PUBLIC_URL`, then set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. SiteSense checks the token with Cloudflare's siteverify on the server, with the client address, and refuses tokens issued for other host names or for another widget action (the sign-in widget sends the action `sitesense-login`). If siteverify cannot be reached, password sign-in fails (it fails closed); passkeys, Google and GitHub keep working. The page's Content Security Policy allows `https://challenges.cloudflare.com` only on `/login` and `/forgot-password`, and only when Turnstile is configured.

For testing, Cloudflare publishes keys that always pass (`1x00000000000000000000AA` / `1x0000000000000000000000000000000AA`) or always fail (`2x00000000000000000000AB` / `2x0000000000000000000000000000000AA`). With those, the host-name and action checks are skipped.

## Email

Password-reset and verification links are sent through one instance-level sender that the operator sets in the environment: `SITESENSE_SMTP_URL` (`smtps://user:pass@host:465`, `smtp://user:pass@host:587` for STARTTLS, or `smtp://127.0.0.1:25?security=none` for a local relay) and `SITESENSE_SMTP_FROM`. They are never sent through a workspace's email connection (Settings → Notifications): workspace administrators control those servers and could read the reset link of anyone they add to their workspace. Without `SITESENSE_SMTP_URL`, the "Forgot password?" page says email is not set up; an administrator resets passwords with `sitesense users reset-password <email>`, which also ends that user's sessions.

Adding a member answers the same way whether or not the address already has an account (so the form cannot be used to find out who has one); marking the email as confirmed and the invitation email only apply to new accounts.

## Rate limits and client address

Sign-in uses SiteSense's database rate limiter, not Better Auth's: 8 password attempts per 15 minutes per address and email, 30 per email from all addresses, 10 two-factor codes per address, 5 reset or verification emails per address and 3 per email per hour, 60 other sign-in requests per address. The client address is the last `X-Forwarded-For` entry, as everywhere in SiteSense (see [security.md](security.md#rate-limits-and-client-addresses)); SiteSense passes it to Better Auth in its own header and drops any copy sent by the client. Sessions record this address.

## Sessions

Sessions last 7 days and are extended once a day while used. The cookie is `sitesense.session_token` (`HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS). A password reset (by email or CLI), disabling a user, and removing a member end their sessions; users can end their other sessions under **Account security**. API keys are separate from sessions, but never outlive or outrank the member who created them: a key stops working when its creator is removed from the workspace or disabled (both also revoke the creator's keys), and its scopes are narrowed to what the creator's current role allows.

## Secrets

Better Auth signs cookies and encrypts two-factor secrets with `BETTER_AUTH_SECRET`. When it is unset, SiteSense derives it from `SITESENSE_SECRET_KEY` (HMAC-SHA256 with the label `sitesense/better-auth/v1`), so existing installations need no new variable. Setting it explicitly is fine; changing it later signs everyone out and makes stored two-factor secrets unreadable (those users then need a new two-factor setup; an administrator can reset their password, which does not touch two-factor, so turn it off for them by deleting their `auth_two_factors` row and setting `users.two_factor_enabled` to false). `sitesense secrets rotate --write-env` pins `BETTER_AUTH_SECRET` to the old derived value for you.

## Upgrading from earlier versions

Migration `0019_better_auth` moves every password hash into `auth_accounts`, lowercases stored emails, and drops the old `sessions` table. Old sessions stored only token hashes, so they cannot be carried over: **everyone signs in once after the upgrade**. Passwords are unchanged. Set `SITESENSE_PUBLIC_URL` before upgrading if it is not set.

## Moving to Neon

SiteSense works with [Neon](https://neon.tech) like any PostgreSQL 17 server. To move an existing installation:

1. In Neon, create a project with PostgreSQL 17 and a database. Copy two connection strings: the **direct** one (host `ep-…​.neon.tech`) and the **pooled** one (host `ep-…-pooler.…​.neon.tech`). Both end in `?sslmode=require&channel_binding=require`; keep that.
2. Stop SiteSense (web and workers) on the old server and take a backup: `sitesense backup before-neon.ssbk`.
3. Restore into the empty Neon database with the **direct** URL (the restore creates the tables first, then loads every row in one long transaction, which is better kept off the pooler):
   ```sh
   DATABASE_URL='postgres://…@ep-….neon.tech/neondb?sslmode=require&channel_binding=require' sitesense restore before-neon.ssbk
   ```
   The restore refuses a backup from another schema version, so run the same SiteSense version on both sides.
4. Point SiteSense at Neon. Use the direct URL for the web app, which applies migrations on start. SiteSense uses only transaction-scoped locks and no session state, so workers may use the pooled URL (Neon's pooler runs in transaction mode); keep `SITESENSE_DB_POOL` small either way, because each process opens up to that many connections. Keep `SITESENSE_SECRET_KEY` (and `BETTER_AUTH_SECRET` if set) unchanged, or stored credentials and two-factor secrets cannot be read.
5. Start SiteSense, sign in, run `sitesense doctor`, and check a job runs. Keep the old database and the backup until you are satisfied.

How SiteSense reads the URL: `sslmode=require` verifies the server certificate and host name (node-postgres's meaning; Neon's certificates are publicly trusted, so this works as is). `channel_binding=require` turns on SCRAM-SHA-256-PLUS, which binds the password exchange to the TLS connection; node-postgres uses it when the server offers it (Neon does) but cannot refuse a server that does not, so certificate verification remains what authenticates the server. Add `uselibpqcompat=true` only if you want libpq's weaker meaning of `sslmode=require`.

Do not run SiteSense's tests against Neon: they create and drop databases. This runbook was written without access to a Neon project; the TLS and channel-binding settings are tested against a local PostgreSQL 17 server configured like Neon (TLS only, SCRAM), see `tests/pg-tls.test.ts`.
