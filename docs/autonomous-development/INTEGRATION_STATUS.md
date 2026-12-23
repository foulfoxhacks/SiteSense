# Integration status

No third-party integration is connected. Outbound webhooks and SMTP email are the only external delivery, and they go only to endpoints and mail servers a workspace owner or admin adds. This table records what each one needs before work can be verified. A missing credential blocks verification of that integration only, never the rest of the program.

| Integration | Needed for | Requirement | Status |
|---|---|---|---|
| PostgreSQL (self-hosted) | multi-process deployments | none | verified locally (17.12) |
| Generic signed webhooks | notifications | none (local receiver for tests) | **verified**; first provider on the integration contract (`@sitesense/integrations`) |
| SMTP | email notifications | an SMTP server (a local test server works) | **verified** against a local sink (STARTTLS, TLS, AUTH PLAIN/LOGIN, refusals) and in the running app; no real mail server or external recipient was used |
| Google Search Console | keywords, rankings, indexing data | Google Cloud OAuth client and a verified property; **user approval needed** | not started |
| Bing Webmaster Tools | search data | API key; **user approval needed** | not started |
| Google Analytics 4 | conversion, traffic | OAuth; **user approval needed** | not started |
| Anthropic API | ContentForge, AnswerSense | API key; spending limit agreed with the user; **approval needed (costs money)** | not started |
| GitHub | developer growth | GitHub App or token | not started |
| Social platforms (14) | social modules | official developer access per platform; publishing always needs human approval | not started |
| Playwright / Chromium | JavaScript rendering | browser download (~150 MB) | not started |

Every provider below is also a `planned` entry in `packages/integrations/src/registry.ts`. Building one means replacing that entry with an `IntegrationProvider` and adding its tests.

Research record: each integration gets a section here before implementation, covering the official docs consulted, the auth model, rate limits, data-use restrictions, the decision, and its limitations.
