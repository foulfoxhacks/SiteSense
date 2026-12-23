# Competitors and discovered backlinks

Under Intelligence, SiteSense compares your websites with competitor sites that you name. It uses only pages it crawls itself. It does not scrape search results, use third-party backlink databases, or estimate traffic, authority or search volume.

## Adding a competitor

Go to Competitors. Choose one of your websites, enter the competitor's URL and set a page budget: 100 pages by default, at most 2,000. Owners, admins and editors can add competitors.

- A competitor must be a public site. A private or local address can only be added by an owner or admin, by ticking "Allow a private or local address", which is meant for development. The check also runs before every request.
- Your own website, or a site that is already a competitor of the same website, is refused.

## Crawling a competitor

"Crawl now" proposes the `crawl.competitor` operation. It goes through the same policy gate and job queue as website crawls, and the default `crawl.*` rule allows it at low risk. Only one crawl per competitor runs at a time. The crawl:

- obeys robots.txt, including Crawl-delay;
- waits 1 second between requests by default and fetches at most two pages at a time;
- stops at the page budget, which is charged to the workspace's `crawl_pages` budget;
- does not check external links, so it sends no requests to your site or to any other site.

## What you see

- **Page inventory:** every URL the crawl reached, with its status (or "robots.txt" if it was disallowed), title and word count.
- **Topics:** the most prominent words and two-word phrases of each page (title and h1 count three times). These are compared with your website's latest successful crawl:
  - shared topics;
  - topics found on two or more of their pages and none of yours;
  - topics found on two or more of your pages and none of theirs.

  Counts are numbers of pages. They say nothing about search demand. Stopwords are English only.
- **Links to your site:** links on their crawled pages that point to your website, with anchor text and whether they are followed or nofollow. A page-level `nofollow` (meta robots or X-Robots-Tag) counts as nofollow.

## Backlinks page

The Backlinks page lists every link to your websites that SiteSense has observed:

- links on crawled competitor pages;
- links on your other websites in the same workspace, found when those websites are crawled.

Each link shows the crawl it was last seen in ("Observed in crawl of example.com on 23 Dec 2026") and when it was first seen. When a later crawl fetches the same page and the link is no longer there, the link is marked **gone**. If a page was not fetched again (because of the budget or an error), its links keep their last known state.

This is not a complete backlink index. It only covers pages SiteSense crawled.
