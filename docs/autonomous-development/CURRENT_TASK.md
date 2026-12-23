# Current task

Phase C (growth capabilities), cycle 19: **AI provider abstraction, Anthropic first** (roadmap item 14).

Acceptance criteria:
- An `AiProvider` on the integration contract (`validate`, `connect`, `health`, `revoke`), with the Anthropic Messages API as the first implementation. It uses plain `fetch`: no SDK dependency.
- The API key is kept only in the encrypted credential store and never shown again. The model is chosen per connection, with defaults verified in the official docs.
- Every call:
  - is checked against and consumes the workspace's `ai_tokens` budget (default 0, so nothing runs until an admin sets a limit), plus an optional cost budget;
  - is logged with prompt hash, model, input/output tokens, cost, latency and outcome;
  - has a timeout and retries with backoff on 429/5xx/529, honouring `retry-after`.
- "Not connected", "budget exhausted" and provider errors are explicit results, not exceptions that crash a page.
- Pricing per model is configurable. Defaults come from the docs and are labelled with the date checked.
- Tests run against a local mock Anthropic server (headers, request shape, errors, retries, timeout, budget refusal, logging); no real API calls.
- The UI shows the provider as "built, needs an Anthropic API key to connect". The capability matrix says "implemented, not verified against Anthropic".
