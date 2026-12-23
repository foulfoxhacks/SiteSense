# Next actions

Phase B, in this order; each is sized for one development cycle.

1. **KeywordBrain** (item 11; CURRENT_TASK.md) from stored Search Console rows.
2. **RankSense** (item 13) from stored Search Console positions: history, movement detection, drop notifications through notify/webhook/email, and a daily scheduled `gsc.sync` (needs a default policy rule).
3. **JavaScript rendering with Playwright** (item 8): the Chromium download was approved on 2026-12-23.

Later (not Phase B): scheduled competitor recrawls, per-language stopwords for topics, URL Inspection and Sitemaps APIs.

Approvals needed from the user (prepared, not blocking):
- A Google Cloud OAuth client (client ID and secret) and a verified Search Console property, to verify the Search Console integration against Google. docs/search-console.md lists the steps.
- Credentials for Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done.
