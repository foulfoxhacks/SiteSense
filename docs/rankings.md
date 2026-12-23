# Rankings (RankSense)

Intelligence → Rankings shows the average position of your queries in Google Search, as Google Search Console reported them. SiteSense does not scrape search results. A query that Search Console has not reported for your site is not tracked.

A position is Google's average over all the searches in which your site appeared, so it is not the same as one search on one day. SiteSense combines days and pages by weighting each position by its impressions.

## Drops and gains

The latest 7 days SiteSense has data for are compared with the 7 days before them. A query is listed when all of these hold:

- its average position changed by **3 or more places**;
- it had **at least 20 impressions in each week**, because a position from a handful of impressions is noise;
- SiteSense has data for **both weeks in full**. Otherwise the page says how far back data is needed.

Select a query to see its daily position, impressions and clicks for the last 28 days of data.

## Notifications

After each Search Console sync, SiteSense checks for drops. When queries dropped, it creates **one notification per website and week**. The notification lists up to five queries with their positions before and after. Its severity is high when a query dropped 10 or more places, and medium otherwise.

The notification goes through the normal path:
- the notification list;
- webhooks subscribed to `notification.rank` or `notification.*`;
- email connections subscribed to those events.

The same week is never notified twice, even if it is synced again later.

## Daily sync

Search Console is synced every day by the scheduler (see [search-console.md](search-console.md#daily-sync)). Drop checks therefore run daily once a property is chosen.

## Verification

All of this is tested against stored rows and a local mock of Google's API. It has not been run against Google itself, because that needs a Google OAuth client from the server administrator.
