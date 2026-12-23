# Next actions

In order. Each is sized for one development cycle.

1. **Packaging and CI** (CURRENT_TASK.md).
2. **Signed webhook notifications**:
   - A `webhooks` table with secrets encrypted by `encryptSecret`.
   - HMAC-SHA256 signatures, delivered as `notify.webhook` jobs through the fabric (retries, dead letters).
   - A settings page.
   - Tested with a local receiver.
3. **Integration framework contract**: `packages/integrations` with install/configure/authorize/validate/health/revoke, using the webhook provider as the first implementation.
4. **API tests**: `/api/v1` auth, scopes, 429 and CSV, run against the Next route handlers.
5. **Per-provider rate quotas** on the fabric.
6. **Playwright rendering**: needs a ~150 MB Chromium download, which counts as installing a dependency.

Approvals needed from the user (prepared, not blocking):
- Credentials for Search Console, Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- Whether to merge `dev/adp` into `master`.
