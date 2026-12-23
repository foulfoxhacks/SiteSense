# Next actions

In order. Each is sized for one development cycle.

1. **Integration framework contract** (CURRENT_TASK.md).
2. **API tests**: `/api/v1` auth, scopes, 429 and CSV, run against the Next route handlers (closes S-6 and known issue 5).
3. **SMTP email notifications**, reusing the webhook delivery pattern. Tested against a local SMTP sink.
4. **Per-provider rate quotas** on the fabric.
5. **Nonce-based CSP** (S-2).
6. **Playwright rendering**: needs a ~150 MB Chromium download, which counts as installing a dependency.

Approvals needed from the user (prepared, not blocking):
- Credentials for Search Console, Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Whether to merge `dev/adp` into `master`.
- Whether to push to a remote, so the CI workflow can run. It is the only way to verify the Docker image and compose stack here.
