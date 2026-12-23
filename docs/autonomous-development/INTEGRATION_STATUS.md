# Integration status

No third-party integration is connected. Outbound webhooks are the only external delivery, and they go only to endpoints a workspace owner or admin adds. This table records what each one needs before work can be verified. A missing credential blocks verification of that integration only, never the rest of the program.

| Integration | Needed for | Requirement | Status |
|---|---|---|---|
| PostgreSQL (self-hosted) | multi-process deployments | none | verified locally (17.12) |
| Generic signed webhooks | notifications, integration framework | none (local receiver for tests) | **verified** locally (tests + browser); not yet behind the integration contract |
| SMTP | email notifications | an SMTP server (a local test server works) | not started |
| Google Search Console | keywords, rankings, indexing data | Google Cloud OAuth client and a verified property; **user approval needed** | not started |
| Bing Webmaster Tools | search data | API key; **user approval needed** | not started |
| Google Analytics 4 | conversion, traffic | OAuth; **user approval needed** | not started |
| Anthropic API | ContentForge, AnswerSense | API key; spending limit agreed with the user; **approval needed (costs money)** | not started |
| GitHub | developer growth | GitHub App or token | not started |
| Social platforms (14) | social modules | official developer access per platform; publishing always needs human approval | not started |
| Playwright / Chromium | JavaScript rendering | browser download (~150 MB) | not started |

Research record: each integration gets a section here before implementation, covering the official docs consulted, the auth model, rate limits, data-use restrictions, the decision, and its limitations.
