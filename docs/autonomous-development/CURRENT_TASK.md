# Current task

Phase A is done. **Phase B, item 8: JavaScript rendering with Playwright** is next, and it is blocked on approval: it needs a Chromium download (~150 MB), which counts as installing a large dependency. Not started.

Acceptance criteria (once approved):
- Rendering is optional per website and off by default; each rendered page counts against a crawl budget (pages and seconds).
- Every request the browser makes (page, scripts, images, redirects) passes the SSRF guard; private addresses are refused unless the website allows them.
- Rendered and raw HTML are both kept so audits can show what changed with JavaScript.
- Tests cover a script-built page, a blocked private-address subrequest and the budget limit, on PGlite and PostgreSQL.

If approval is not given, the next unblocked item is Phase B item 9 (SiteAudit expansion).
