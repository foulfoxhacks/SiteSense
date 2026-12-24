# Next actions

Cycle 34 (Better Auth sign-in) is done. Next: Phase E3 (CURRENT_TASK.md, cycle 35). For the user, to finish the sign-in setup on their deployment (docs/authentication.md):
- Set `SITESENSE_PUBLIC_URL`; optionally `BETTER_AUTH_SECRET` (otherwise derived from `SITESENSE_SECRET_KEY`).
- Google sign-in: a new "Web application" OAuth client with redirect URI `<SITESENSE_PUBLIC_URL>/api/auth/callback/google`; GitHub: an OAuth app with callback `<SITESENSE_PUBLIC_URL>/api/auth/callback/github`; Turnstile: a widget for the public host name.
- Moving to Neon: the runbook in docs/authentication.md, "Moving to Neon".

Phase E1 is done; E2 cycles 31 (plugin isolation) and 32 (plugin status in the app and API, signing CLI, worker end to end) are done. E2 cycle 33 (Docker on Node.js 26, re-enable from the app) is done. Next: E3 (move handlers' bookkeeping onto `ctx.fenced`, known issue 34; persistent previews; site-level checks after remediation). Needs the user: starting the systemd units on a CI runner with sudo (known issue 10); a real SMTP provider and one test message (INTEGRATION_STATUS.md); adding the MCP server to their own AI client.


Phase D (cycles 23 to 26) is done. Candidates without credentials:
1. Done in cycle 32: a Plugins panel in the app.
4. Done in cycle 33: the Docker image is on Node.js 26.
2. MCP: resources and prompts (only tools exist now); test with a third-party MCP client once the user chooses one.
3. Remediation: a site-level check after apply (a full crawl compared with the previous one).

Earlier candidates, still open:

Phase C cycles 18 (ConversionPilot), 19 (AI provider), 20 (ContentForge/AnswerSense), 21 (GitHub/Discord/Telegram) and 22 (PublishPilot with Mastodon) are done.

Next candidates:
1. Bluesky (AT Protocol) as the second PublishPilot provider, against a local mock (app password; `com.atproto.server.createSession`, `com.atproto.repo.createRecord`).
2. Chat digests (a daily summary instead of one post per notification).
3. PublishPilot: optional four-eyes rule (the approver must not be the author), media attachments.
4. Drafting social posts from ContentForge drafts.

Approvals and credentials needed from the user (prepared, not blocking):
- An Anthropic API key and daily `ai_tokens` / `ai_cost_cents` limits (docs/ai.md).
- A Google OAuth client (docs/search-console.md).
- A GitHub fine-grained token (read-only Metadata and Issues), a Discord webhook and a Telegram bot for test channels (docs/developer-growth.md).
- A Mastodon test account and access token (`write:statuses`, `read:accounts`), plus a `publish_posts` limit. Approving a post then publishes it publicly (docs/publish.md).
- Credentials for Bing and GA4.
- For WordPress remediation: a site URL and an Application Password for a user who can edit pages and posts, ideally on a staging site first (docs/adapters.md).
