# Next actions

In order. Each is sized for one development cycle.

1. **Shared rate limiter in the database** (CURRENT_TASK.md): closes S-5 (login limits per replica) and S-11 (unthrottled invalid keys).
2. **Key rotation command** for `SITESENSE_SECRET_KEY` (known issue 9): re-encrypts webhook secrets and integration credentials (now including SMTP passwords).
3. **Per-provider rate quotas** on the fabric; use them for webhook and email delivery per connection.
4. **Nonce-based CSP** (S-2).
5. **Playwright rendering** (Phase B): needs a ~150 MB Chromium download, which counts as installing a dependency.

Approvals needed from the user (prepared, not blocking):
- Credentials for Search Console, Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Sending email to a real mailbox through a real SMTP server is an external action; it has not been done. Email delivery is verified only against a local test sink.
