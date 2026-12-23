# Next actions

Phase A is done. In order; each is sized for one development cycle.

1. **Playwright rendering** (Phase B item 8; CURRENT_TASK.md): needs approval for the Chromium download.
2. **SiteAudit expansion** (Phase B item 9): schema.org vocabulary checks, more indexability checks. Needs nothing external; can go first if item 1 waits.
3. **Search Console integration** (Phase B item 10): needs OAuth credentials to verify.

Approvals needed from the user (prepared, not blocking):
- The Chromium download for Playwright.
- Credentials for Search Console, Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done. Email delivery is verified only against a local test sink.
