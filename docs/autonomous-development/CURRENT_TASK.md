# Current task

**Cycle 7: SMTP email notifications** (NEXT_ACTIONS item 1). Not started; selected as next.

Acceptance criteria:
- An `smtp` provider on the integration contract. It replaces the planned entry in `packages/integrations/src/registry.ts`.
  - Config: host, port, TLS mode, username, password (encrypted in the generic store), from address and recipients.
  - Validation: refuses private hosts unless the connection opts in, like webhooks.
- Delivery runs as fabric jobs (`email.deliver`), with retries and the same notification events and subscriptions as webhooks.
- Health comes from real results: a connection check (EHLO + AUTH) on "Check now", and the last delivery outcome.
- Tested against a local SMTP sink started inside the test. No external mail is sent; sending to real recipients is an external action and stays with the user.
- No new runtime dependency unless it is clearly justified. A minimal SMTP client over `node:net`/`node:tls` is preferred.
