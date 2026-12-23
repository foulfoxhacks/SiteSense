# Current task

Cycle 15: **KeywordBrain** (Phase B item 11), built only on stored Search Console rows (`gsc_rows`).

Acceptance criteria:
- Per website and date range:
  - queries with clicks, impressions, CTR (clicks / impressions, recomputed from sums) and impression-weighted average position;
  - the same per page, and per query and page.
- Trends: the chosen period against the previous period of equal length, as differences of observed numbers (no forecasts).
- Cannibalization: queries where two or more pages of the site each get a meaningful share of impressions in the period, with the numbers per page.
- Striking distance: queries with an average position from 8 to 20 (inclusive; bounds documented) and enough impressions, sorted by impressions.
- No invented volumes, difficulty or traffic estimates anywhere. Every table names its source and date range ("observed, Google Search Console").
- With no Search Console connection or no rows, the Keywords page says that data appears after you connect and sync Search Console, and links to the settings page.
- Tests:
  - pure analysis functions, with unit tests on fixture rows;
  - a database-backed test;
  - the UI at 320 px;
  - runs on PGlite and PostgreSQL.
