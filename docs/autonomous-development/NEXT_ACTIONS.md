# Next actions

Phase B is complete. Candidates for the next phase (ask the user to choose):

1. Verify Search Console, KeywordBrain and RankSense against Google. This needs a Google Cloud OAuth client and a verified property from the user (docs/search-console.md lists the steps).
2. Rendering for competitor crawls; a rendered-vs-served comparison audit check (content that exists only after scripts).
3. Scheduled competitor recrawls; per-language stopwords for topics; URL Inspection and Sitemaps APIs; configurable KeywordBrain and RankSense thresholds.
4. Build the Docker image with `SITESENSE_RENDERING=1` in CI.

Approvals needed from the user (prepared, not blocking):
- A Google OAuth client, as above.
- Credentials for Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done.
