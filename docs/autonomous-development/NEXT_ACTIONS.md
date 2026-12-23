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
- **GitHub Actions billing** on the foulfoxhacks account. CI jobs are not started until it is fixed (KNOWN_ISSUES 10). After that, rerun run 51275453614 and fix whatever the container job finds.
