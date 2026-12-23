# Known issues

| # | Issue | Impact | Status |
|---|---|---|---|
| 1 | Windows checkouts longer than 260 characters: Node cannot spawn esbuild, `initdb` or `postgres` from `node_modules`. | Dev tooling only. | Workaround: `ESBUILD_BINARY_PATH` and `SITESENSE_PG_BIN` pointing to short-path copies (docs/install.md). |
| 2 | Lease takeover after a worker crash waits the full lease (default 60 s). | Recovery latency. | By design. Lower `leaseMs` trades heartbeat load for faster takeover. |
| 3 | Claims are serialized by one advisory lock (it now also guards rate quotas). | Claim throughput is bounded by one short transaction at a time; this has not been measured at scale. | Accepted for now. Revisit with per-key locks if claims become a bottleneck. |
| 4 | CSP allowed inline scripts and styles. | Weaker XSS defence in depth. | Fixed in cycle 11 (nonce-based CSP; SECURITY_REVIEW S-2). |
| 5 | No automated tests for `/api/v1` routes. | Regressions in the API surface would go unnoticed. | **Fixed** in cycle 6 (`apps/web/test/api.test.ts`). |
| 6 | The UI "Stop" control for running actions has not been exercised in a browser. The cancellation path under it is covered by tests. | Low. | Open. |
| 7 | `packages/auth/` is left on disk with only an ignored `node_modules` folder after the stub was removed. | None; pnpm ignores it. Delete the folder by hand. | Cosmetic. |
| 8 | Audit titles are stored at crawl time. | Wording fixes appear after the next crawl. | By design. |
| 9 | Changing `SITESENSE_SECRET_KEY` makes webhook secrets and stored integration credentials (SMTP passwords) unreadable. | Deliveries fail until webhooks are recreated. | **Fixed** in cycle 9: `sitesense secrets rotate` re-encrypts everything in one transaction (docs/configuration.md). A lost key still cannot be recovered, by design. |
| 10 | systemd units have never run. | Packaging for non-container installs may have defects. | Open: needs a Linux host with systemd. (The Docker image and compose stack are verified by CI.) |
| 11 | Webhook and email deliveries are kept indefinitely. | The tables grow slowly. | Open: add retention alongside other housekeeping. |
| 12 | Email delivery has been tested only against a local SMTP sink. | Interoperability quirks of real servers (unusual AUTH replies, very long multi-line replies) may show up. | Open: needs a real SMTP server, which is the user's call. |
| 13 | Structured data is checked in JSON-LD only, against a built-in list of 847 schema.org types written from the schema.org hierarchy. | Microdata/RDFa are not checked; a type newer than the list shows as "not a type SiteSense knows" (low severity, never "invalid"). | Accepted; extend the list as needed. |
| 16 | Fixed in cycle 13: a PostgreSQL connection closed by the server while idle (restart, failover, admin termination) crashed the process, because the pool had no "error" listener. | Web or worker process exit on a database restart. | Fixed: the pool logs `db.pool.connection-lost` and replaces the connection. |
| 14 | Competitor crawls run only on demand (no schedule), and topic terms use English stopwords only. | Topics on non-English sites contain function words; competitor data ages until someone crawls again. | Open: add a recrawl interval per competitor and per-language stopwords. |
| 15 | Discovered backlinks only cover pages SiteSense crawled (competitors and the workspace's own websites). | Not a backlink index; most of the web's links to a site are not seen. | By design (no third-party link databases); stated on the Backlinks page. |
| 17 | Search Console is verified only against a local mock of Google's documented API. | The first real connection may find differences (error statuses, field details); see INTEGRATION_STATUS.md for the doc gaps. | Open: needs a Google OAuth client from the user. |
| 18 | A Search Console sync stops after 40 requests (up to 1M rows); larger properties need several syncs with shorter ranges. Syncs run daily on the schedule since cycle 16. | Very large properties may be cut short. | Open. |
| 19 | KeywordBrain thresholds (striking distance 8 to 20 and 20 impressions; competing pages 50 impressions, 10 % share, 10 impressions) are fixed. | Small sites may see empty sections. | Open: make them settings if users need it. |
| 20 | RankSense sends at most one notification per website and week; drops that appear only after a later re-sync of the same week are shown on the Rankings page but not notified. Thresholds (3 places, 20 impressions) are fixed. | A late drop may be missed by notification. | Open: by design for now. |
| 21 | JavaScript rendering: competitor crawls are not rendered; a resumed crawl counts the render cap again from zero; the Docker image with `SITESENSE_RENDERING=1` is not built in CI. | Some pages are audited unrendered; the optional image variant is unverified. | Open. |
