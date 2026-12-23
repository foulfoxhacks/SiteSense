# Next actions

Phase D, in order: 24 remediation with rollback and verification (roadmap 20), 25 Digital Twin previews (roadmap 21), 26 MCP server and plugin SDK (roadmap 22). Cycle 23 (framework adapters) is done.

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
