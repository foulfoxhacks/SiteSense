# Next actions

In order. Each is sized for one development cycle.

1. **API tests** (CURRENT_TASK.md).
2. **SMTP email notifications** as the second provider on the integration contract (it is listed as planned in the registry). Tested against a local SMTP sink.
3. **Key rotation command** for `SITESENSE_SECRET_KEY` (known issue 9), now that credentials have one storage path per provider.
4. **Per-provider rate quotas** on the fabric.
5. **Nonce-based CSP** (S-2).
6. **Playwright rendering**: needs a ~150 MB Chromium download, which counts as installing a dependency.

Approvals needed from the user (prepared, not blocking):
- Credentials for Search Console, Bing, GA4 and the Anthropic API (see INTEGRATION_STATUS.md).
- (Done 2026-12-23: `dev/adp` fast-forwarded into `master` at c264513; CI green on master, run 51283083327.)
