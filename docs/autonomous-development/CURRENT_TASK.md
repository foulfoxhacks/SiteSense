# Current task

Cycle 14: **Search Console integration** (Phase B item 10), built and verified against a local mock of Google's OAuth and Search Console APIs. The user has not provided a Google OAuth client, so it cannot be connected for real.

Acceptance criteria:
- An `IntegrationProvider` "google-search-console" (auth "oauth2") on the integration contract: authorization code flow with PKCE (S256) and a state parameter bound to the user and workspace, token exchange, refresh tokens encrypted in the generic store, access token refresh, revoke (Google revoke endpoint + local erase), health from a real API call.
- The OAuth client id/secret come from configuration (`SITESENSE_GOOGLE_CLIENT_ID`, `SITESENSE_GOOGLE_CLIENT_SECRET`); without them the Integrations page says "Built; needs a Google OAuth client to connect" and nothing can be started.
- A fabric operation syncs Search Analytics rows (date, page, query; clicks, impressions, CTR, position) for a property and date range, paginated, with a rate quota per connection, stored with provenance observed / Google Search Console.
- Tests against a mock server written in the tests that follows Google's documented request and response shapes; PGlite and PostgreSQL.
- Capability matrix: "implemented, not verified against Google". Never shown as connected without a real connection.
