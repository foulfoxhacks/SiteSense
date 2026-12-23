# Next actions

Phase C, in order (cycle 18, ConversionPilot, is done):

1. Cycle 19: AI provider abstraction with Anthropic first (CURRENT_TASK.md).
2. Cycle 20: ContentForge (drafts from crawled content and findings, always human-reviewed, with provenance) and AnswerSense (deterministic answer-engine readiness checks, optional AI suggestions).
3. Cycle 21: GitHub provider (observed repo stats), Discord and Telegram notification providers, tested against local mocks.
4. Cycle 22: PublishPilot approval workflow, then social providers one at a time against local mocks.

Later candidates:
- Verify Search Console, KeywordBrain and RankSense against Google; this needs a Google Cloud OAuth client and a verified property from the user (docs/search-console.md).
- Rendering for competitor crawls; scheduled competitor recrawls.
- ConversionPilot: more than two variants, segments, sequential testing.

Approvals needed from the user (prepared, not blocking):
- A Google OAuth client, as above.
- Credentials for Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done.
