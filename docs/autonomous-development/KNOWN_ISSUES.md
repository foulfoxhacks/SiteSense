# Known issues

| # | Issue | Impact | Status |
|---|---|---|---|
| 1 | Windows checkouts longer than 260 characters: Node cannot spawn esbuild, `initdb` or `postgres` from `node_modules`. | Dev tooling only. | Workaround: `ESBUILD_BINARY_PATH` and `SITESENSE_PG_BIN` pointing to short-path copies (docs/install.md). |
| 2 | Lease takeover after a worker crash waits the full lease (default 60 s). | Recovery latency. | By design. Lower `leaseMs` trades heartbeat load for faster takeover. |
| 3 | Claims are serialized by one advisory lock. | Claim throughput is bounded by one short transaction at a time; this has not been measured at scale. | Accepted for now. Revisit with per-key locks if claims become a bottleneck. |
| 4 | CSP allows inline scripts and styles. | Weaker XSS defence in depth. | Open (SECURITY_REVIEW S-2). |
| 5 | No automated tests for `/api/v1` routes. | Regressions in the API surface would go unnoticed. | Open; roadmap item 7. |
| 6 | The UI "Stop" control for running actions has not been exercised in a browser. The cancellation path under it is covered by tests. | Low. | Open. |
| 7 | `packages/auth/` is left on disk with only an ignored `node_modules` folder after the stub was removed. | None; pnpm ignores it. Delete the folder by hand. | Cosmetic. |
| 8 | Audit titles are stored at crawl time. | Wording fixes appear after the next crawl. | By design. |
| 9 | Changing `SITESENSE_SECRET_KEY` makes webhook secrets (and any future stored credentials) unreadable. | Deliveries fail until webhooks are recreated. | Open: needs a key-rotation command that re-encrypts with the new key. |
| 10 | Docker image, compose stack, systemd units and the CI workflow have never run. | Packaging may have defects. | Open. Pushed to the private repo foulfoxhacks/sitesense on 2026-12-23, but GitHub did not start the CI jobs: "recent account payments have failed or your spending limit needs to be increased" (run 51275453614). Needs the account owner to fix Actions billing, then `gh run rerun 51275453614`. |
| 11 | Webhook deliveries are kept indefinitely. | The table grows slowly. | Open: add retention alongside other housekeeping. |
