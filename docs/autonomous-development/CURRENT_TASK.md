# Current task

**Cycle 5: integration framework contract** (NEXT_ACTIONS item 1). Not started; selected as next.

Acceptance criteria:
- A `packages/integrations` package defining one provider contract. It covers:
  - `install`, `configure`, `authorize`, `validate`, `health`, `sync` and `revoke`.
  - Typed config schemas.
  - Capability flags.
  - Credential storage through `encryptSecret`.
- A registry the web app reads, so Settings → Integrations lists providers from code rather than a static list.
- The generic webhook (cycle 4) reimplemented as the first provider behind the contract, with its existing tests still passing unchanged.
- Health results stored and shown, with no fabricated state for providers that are not connected.
- Tests: the contract lifecycle on a fake provider, the webhook provider through the contract, and workspace isolation.
