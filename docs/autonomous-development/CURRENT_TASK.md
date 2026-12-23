# Current task

Cycle 17: **JavaScript rendering with Playwright** (Phase B item 8). The Chromium download was approved by the user on 2026-12-23.

Acceptance criteria:
- `playwright-core` (or `playwright`) is installed in the workspace through pnpm. Chromium is installed through Playwright's own installer with `PLAYWRIGHT_BROWSERS_PATH` set to a short folder. The size and version are recorded.
- Rendering is optional per website (off by default) and budgeted (each rendered page counts against a budget, with a page cap per crawl).
- Every request the browser makes is intercepted and checked by the same SSRF guard as the crawler (no private addresses unless the site allows them, no other schemes). Service workers are blocked.
- Rendered HTML feeds the same parser and audit; the stored crawl says which pages were rendered.
- If Chromium is missing, rendering is reported as unavailable, and the crawl still works without it.
- Tests run against local fixture sites only. Rendering tests are opt-in behind an env flag, or CI installs Chromium; the choice is documented.
- The Docker image still builds and rendering stays optional there.
