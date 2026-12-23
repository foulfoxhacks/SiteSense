# Next actions

Phase C, in order (cycles 18 ConversionPilot and 19 AI provider are done):

1. Cycle 20: ContentForge and AnswerSense (CURRENT_TASK.md).
2. Cycle 21: GitHub provider (observed repo stats), Discord and Telegram notification providers, tested against local mocks.
3. Cycle 22: PublishPilot approval workflow, then social providers one at a time against local mocks.

Later candidates:
- Verify the Anthropic adapter against the real API; it needs an API key and agreed budgets from the user (docs/ai.md).
- Other AI providers (OpenAI, Gemini, OpenRouter); streaming and prompt caching.
- Verify Search Console, KeywordBrain and RankSense against Google; it needs a Google Cloud OAuth client and a verified property from the user.
- ConversionPilot: more than two variants, segments, sequential testing.

Approvals needed from the user (prepared, not blocking):
- An Anthropic API key and daily `ai_tokens` / `ai_cost_cents` limits (it costs money).
- A Google OAuth client, as above.
- Credentials for Bing and GA4 (see INTEGRATION_STATUS.md).
