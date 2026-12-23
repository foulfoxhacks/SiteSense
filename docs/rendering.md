# JavaScript rendering

Some sites build their content in the browser. Fetched as plain HTML, those pages look empty or thin, and links that scripts add are never found. With rendering on, SiteSense opens pages in headless Chromium after fetching them. It then audits the DOM as it is after the scripts ran.

## Turning it on

Websites → (a website) → **JavaScript rendering**:

- **Render pages with JavaScript**: off by default.
- **Pages to render per crawl**: 1 to 500, default 50. Only the first pages of a crawl are rendered; the rest are parsed as fetched.

Each rendered page also uses the workspace's `render_pages` budget (1,000 a day by default; see Policies & budgets). A crawl that would go over the budget is refused like any other.

The panel says whether rendering is available on the server. When Chromium is not installed, crawls still run and parse pages as fetched, and the crawl history shows "unavailable".

## Installing Chromium

SiteSense uses the `playwright-core` package (installed with the other dependencies) and Playwright's **headless shell** build of Chromium. The browser is not installed automatically. Install it with Playwright's own installer:

```sh
cd packages/renderer
PLAYWRIGHT_BROWSERS_PATH=/opt/sitesense-pw-browsers node node_modules/playwright-core/cli.js install --only-shell chromium
# on Linux, add --with-deps (needs root) to install the system libraries Chromium needs
```

Set the same `PLAYWRIGHT_BROWSERS_PATH` for the web app and the workers. Without it, Playwright uses a per-user cache folder. Playwright 1.66.1 installs Chrome Headless Shell 161.0.8219.4. The download is about 141 MiB (147,480,596 bytes with its helpers on Windows), and it unpacks to about 328 MiB.

Docker: the image has no browser by default. Build with `--build-arg SITESENSE_RENDERING=1` to include it (see [install.md](install.md#docker)).

## What the browser may do

The browser never reaches the network itself. SiteSense intercepts every request:

- The page's own document is answered with the HTML the crawler already fetched, so there is no second fetch.
- Other http(s) requests (scripts, styles, API calls) are fetched by SiteSense with the crawler's address checks. Private and local addresses are refused unless the website allows them, and every redirect is checked.
- Images, media and fonts are skipped.
- Navigations away from the page (script redirects, frames) are refused, and the page stays as it was.
- WebSockets, service workers, downloads, dialogs, and methods other than GET, HEAD and POST are refused.
- Each page gets at most 60 requests, 8 MB and 15 seconds.
- Each page uses a new, empty browser context: no cookies or storage carry over.

The crawl explorer stores, for each rendered page, the time, the number of requests, whether a cap was reached, and the refused requests (up to 20).

## Limits

- Competitor crawls are not rendered.
- Rendering adds a few seconds per page. Keep the page count low for large sites.
- Resumed crawls count the rendering cap again from zero for the remaining pages.
