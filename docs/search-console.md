# Google Search Console

SiteSense can read Search Analytics data (clicks, impressions, CTR and average position per page, query and day) from Google Search Console. It uses read-only access (`webmasters.readonly`) and stores the data with the provenance "observed, Google Search Console".

**Status: built, and tested only against a local mock of Google's documented API.** It has not been run against Google, because that needs a Google OAuth client, and none has been set up for this project. Treat the first real connection as the first real test.

## What the server administrator sets up (once)

SiteSense never creates Google projects or OAuth clients itself.

1. In the [Google Cloud console](https://console.cloud.google.com/):
   - create a project;
   - enable the **Google Search Console API**;
   - configure the OAuth consent screen;
   - create an **OAuth client ID** of type **Web application**.
2. Add this authorized redirect URI, using your SiteSense address:
   `https://<your SiteSense address>/api/oauth/google-search-console/callback`
3. Set these environment variables and restart SiteSense:

| Variable | Value |
|---|---|
| `SITESENSE_GOOGLE_CLIENT_ID` | the client ID |
| `SITESENSE_GOOGLE_CLIENT_SECRET` | the client secret |
| `SITESENSE_PUBLIC_URL` | the address users open SiteSense at, such as `https://sitesense.example.com`. It must match the redirect URI. |

Until all three are set, Settings → Search Console says "Built, needs a Google OAuth client to connect", and nobody can start a connection. While your consent screen is in Google's "testing" mode, only the test users you list there can connect, and Google expires their refresh tokens after 7 days.

## Connecting (owners and admins)

1. Go to Settings → Search Console and choose **Connect with Google**.
2. Sign in on Google's page and allow access. SiteSense never sees your Google password.
3. Back in SiteSense, choose the property to read and the SiteSense website its data belongs to. Only properties where the account is an owner, full user or restricted user can be chosen.
4. Choose **Sync now**.

How the connection is protected:

- The sign-in uses the authorization code flow with PKCE (S256).
- Its `state` value is single use, bound to the person and workspace that started it, and expires after 10 minutes.
- SiteSense asks for offline access, so syncs can run when nobody is signed in. The refresh token and the current access token are stored encrypted with `SITESENSE_SECRET_KEY`. Access tokens are refreshed when they expire.
- If Google stops accepting the authorization (`invalid_grant`, for example after you remove access in your Google account), the connection is marked as an error, with the message "Connect Search Console again".

**Remove** asks Google to revoke the authorization, then erases the tokens, whatever Google answered. Data that was already synced stays in SiteSense.

## Syncing

**Sync now** proposes the `gsc.sync` operation through AutoPilot, like a crawl. By default it fetches the 28 days ending 3 days ago, because Google's final data lags by about 2 to 3 days. Days are Pacific Time, as in Search Console. You can also sync a range of up to about 16 months.

A sync:

- calls `searchAnalytics.query` for web search with the dimensions date, query and page, `dataState: final`, and 25,000 rows per request, paging with `startRow`;
- stores each row and replaces the numbers of a day that was synced before (Google can revise them);
- stays under Google's limits (1,200 queries per minute per site and per user):
  - it waits at least 200 ms between requests;
  - it makes at most 40 requests per sync, counted against the workspace's `api_calls` budget;
  - the job queue starts at most 24 syncs per connection per day;
- on a quota error (HTTP 429 or `rateLimitExceeded`/`quotaExceeded`), fails the attempt so the queue retries it with backoff.

Search Console does not report every query: it leaves out anonymized queries, so totals by query add up to less than totals by page.

## Not built yet

- URL Inspection, the Sitemaps API, and other search types (image, video, news, Discover).
- Showing the data: KeywordBrain ([keywords.md](keywords.md)) and RankSense ([rankings.md](rankings.md)) build on these rows.

## Daily sync

The scheduler proposes a `gsc.sync` of the last 28 days of final data for each connected Search Console connection with a property, when its last sync started more than 20 hours ago and none is in flight. Days already stored are fetched again, so Google's late corrections are kept. The default policy rule "Scheduled Search Console syncs (read-only)" (`gsc.sync`, allow, low risk) lets it run without approval. Workspaces created before this rule existed get it from migration `0009_gsc_sync_policy`, unless an admin had already set a rule for `gsc.sync`. Change or delete the rule on the Policies page to require approval or to stop scheduled syncs.
