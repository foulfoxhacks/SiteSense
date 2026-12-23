# Next actions

Phase C, in order (cycles 18 ConversionPilot, 19 AI provider, 20 ContentForge/AnswerSense and 21 GitHub/Discord/Telegram are done):

1. Cycle 22: PublishPilot approval workflow (drafts, review queue, role-based approval, scheduled publish job, audit, cancel, quotas), then social providers one at a time against local mocks (CURRENT_TASK.md).

Later candidates:
- Chat digests (a daily summary instead of one post per notification).
- Verify Anthropic, ContentForge and draft quality with a real key; this needs an API key and agreed budgets from the user (docs/ai.md).
- AnswerSense: more languages; tracking citations in AI assistants (needs their official APIs).
- Other AI providers; Search Console against Google (needs an OAuth client).

Approvals needed from the user (prepared, not blocking):
- An Anthropic API key and daily `ai_tokens` / `ai_cost_cents` limits.
- A Google OAuth client.
- A GitHub fine-grained token (read-only Metadata and Issues), a Discord webhook and a Telegram bot for test channels (docs/developer-growth.md).
- Credentials for Bing and GA4.
