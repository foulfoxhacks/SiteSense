# Current task

Cycle 16: **RankSense** (Phase B item 13), using Search Console positions only. No SERP scraping.

Acceptance criteria:
- Position history per query (and per query and page) from stored rows: daily impression-weighted position, with impressions shown beside it, because a position with few impressions is noise.
- Movement detection: compare the latest 7 days with the 7 days before. A query counts as a significant drop when:
  - its position worsens by at least a threshold (default 3 places);
  - it had enough impressions in both windows (default 20 each);
  - both windows are fully covered by synced data.
- Notifications: each new significant drop (deduplicated per query and window) creates a notification of kind "rank". It goes through the existing notify path, so the webhook and email subscriptions receive it.
- A daily scheduled `gsc.sync` for connections with a property, proposed by the observation agent. Policy: add a default rule for `gsc.sync` in new workspaces, and a migration that adds it to existing ones (documented).
- UI: a Rankings page with drops and gains, and a history table for one query. With no data it says that data appears after Search Console is connected and synced.
- Tests:
  - pure detection on fixture rows;
  - notifications and webhook/email delivery jobs created for drops;
  - the schedule tick;
  - runs on PGlite and PostgreSQL.
