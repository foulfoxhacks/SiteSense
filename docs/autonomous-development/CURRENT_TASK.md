# Current task

Phase C, cycle 21: **developer and community growth** (roadmap item 17).

Acceptance criteria:
- **GitHub provider** on the integration contract (REST, observed data only):
  - a fine-grained personal access token, or an OAuth token, kept in the encrypted store;
  - per repository: stars, forks, watchers and open issues, stored as dated snapshots so stars over time come from observations;
  - releases, and issues opened and closed per period;
  - honours rate-limit headers (`x-ratelimit-*`, `retry-after`), with a free health check;
  - tested against a local mock of the documented endpoints;
  - status "built, needs a token to connect".
  Never use the developer's own gh token.
- **Discord and Telegram notification providers**:
  - Discord: incoming webhook URL. Telegram: bot token and chat id, sent through `sendMessage`.
  - They post notifications and digests to a channel the user configures, through the existing notification routing.
  - Rate limits honoured (Discord `retry_after`; Telegram 429 `parameters.retry_after`).
  - Secrets encrypted.
  - Tested against local mocks only; status "built, needs a token to connect".
- No real API calls, accounts, bots or posts. Docs, capability matrix and INTEGRATION_STATUS updated.
