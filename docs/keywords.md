# Keywords (KeywordBrain)

Intelligence → Keywords shows what Google Search Console reported for one of your websites. It needs a Search Console connection whose property is linked to that website, and at least one sync (see [search-console.md](search-console.md)). Until then the page says so and shows nothing else.

Every number is observed data:

- **Clicks and impressions** are sums over the days in the period.
- **CTR** is total clicks divided by total impressions.
- **Position** is Google's average position, averaged over the days and pages weighted by impressions. A day with 300 impressions at position 10 counts three times as much as a day with 100 at position 2.

SiteSense shows no search volumes, keyword difficulty, traffic forecasts or "opportunity scores".

## Period

The period ends on the **latest day SiteSense has data for**, not today: Google's final data lags by 2 to 3 days, and syncs are not continuous. You can choose 7, 28 or 90 days.

The period is compared with the period of the same length right before it, **only if SiteSense has data for all of that earlier period**. Otherwise the page says there is no comparison, rather than showing everything as new. If the chosen period starts before the first synced day, the page says it is only partly covered.

Search Console leaves out anonymized (rare) queries. All totals on this page count only the queries Google reported, so they are lower than the site totals in Search Console's own charts.

## Sections

- **Queries** and **Pages**: the top 50 by clicks, with the change from the previous period under each value. For position, a lower number is better. A rising position number is shown in red.
- **Striking distance**: queries with an average position from 8 to 20 (both included) and at least 20 impressions, sorted by impressions, with the page that got the most impressions for each query. These rank just below or past the first page of results.
- **Pages competing for the same query**: queries with at least 50 impressions where two or more of your pages each got at least 10 % of the impressions (and at least 10). Google may then show different pages for the same search.
