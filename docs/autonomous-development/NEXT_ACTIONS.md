# Next actions

Phase B, in this order; each is sized for one development cycle.

1. **CompetitorGraph and backlink discovery** (item 12; CURRENT_TASK.md). Local fixture sites only.
2. **Search Console integration** (item 10): OAuth 2.0 + PKCE provider and a sync operation, verified against a local mock server. Real use needs a Google OAuth client from the user.
3. **KeywordBrain** (item 11) from stored Search Console rows.
4. **RankSense** (item 13) from stored Search Console positions, with drop notifications.
5. **JavaScript rendering with Playwright** (item 8): the Chromium download was approved on 2026-12-23.

Approvals needed from the user (prepared, not blocking):
- A Google Cloud OAuth client (client id/secret) and a verified Search Console property, to verify the Search Console integration against Google.
- Credentials for Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done.
