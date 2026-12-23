# Next actions

In order. Each is sized for one development cycle.

1. **Per-provider rate quotas** on the fabric (CURRENT_TASK.md); use them for webhook and email delivery per connection.
2. **Nonce-based CSP** (S-2).
3. **Playwright rendering** (Phase B): needs a ~150 MB Chromium download, which counts as installing a dependency.

Approvals needed from the user (prepared, not blocking):
- Credentials for Search Console, Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done. Email delivery is verified only against a local test sink.
