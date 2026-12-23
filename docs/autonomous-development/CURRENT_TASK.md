# Current task

Cycle 13: **CompetitorGraph and backlink discovery from crawlable public data only** (Phase B item 12).

Acceptance criteria:
- Users add competitor sites for one of their websites (owners, admins and editors; private-network competitors only by owners/admins).
- A typed operation `competitor.crawl` crawls a competitor with the existing crawler: robots.txt, page budget (default 100), slower politeness delay (default 1 s), SSRF checks, through the policy gate and the Execution Fabric, with one crawl per competitor at a time.
- Stored per competitor crawl: page inventory (URL, status, title, h1, words) and topic terms per page.
- Topic overlap between the user's latest crawl and the competitor: shared topics, competitor-only topics, user-only topics, counted in pages. No search volumes or estimates.
- Discovered backlinks: links from crawled competitor pages (and from the workspace's other crawled websites) to the user's site, with provenance "observed in crawl of X on date", first/last seen, and lost when a recrawl of the source page no longer has the link.
- UI: Competitors list + detail (inventory, overlap), Backlinks page; WCAG 2.2 AA, 320 px, refused forms keep input.
- Tests on local fixture sites only, PGlite and PostgreSQL.

After that: Search Console (item 10, against a local mock), KeywordBrain (11), RankSense (13), then JavaScript rendering (8, download approved).
