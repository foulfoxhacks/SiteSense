# Conversions (ConversionPilot)

ConversionPilot is first-party analytics: a small script from your own SiteSense server counts pageviews and the events you choose on your website. Goals, funnels and simple A/B experiments are computed from those stored events. No third party is involved, and every number on the Conversions page was counted from events your website sent.

## Set up

1. Open **Conversions**, pick the website and choose **Turn on tracking** (owners and admins). SiteSense creates a site key and allows events from the website's own origin.
2. Add the tag shown under **Install on your website** to every page, inside `<head>`:

   ```html
   <script defer src="https://sitesense.example.com/api/collect/script.js" data-site="SITE_KEY"></script>
   ```

   The address is `SITESENSE_PUBLIC_URL` when it is set, otherwise the address you opened SiteSense with.
3. Count clicks as events with an attribute, `<button data-sitesense-event="signup">`, or from code with `sitesense.track("signup")`.
4. Add goals (a page path such as `/thanks`, a prefix such as `/docs/*`, or an event name), funnels (2 to 6 steps) and experiments on the Conversions page. Editors can do this; tracking settings need an owner or admin.

If your website has more than one origin (for example `https://example.com` and `https://www.example.com`), list all of them under **Tracking settings**. Events from any other origin are refused.

## Privacy

What the script does:

- **Nothing at all** when the browser sends Do Not Track or Global Privacy Control, or is automated (`navigator.webdriver`). The server also drops any request that carries `DNT: 1` or `Sec-GPC: 1`, so an outdated copy of the script cannot get around it.
- **No cookies.** The script sets none and sends its requests with `credentials: "omit"`.
- **No fingerprinting.** It reads no screen size, fonts, plugins, user agent details or other device characteristics.
- **Path only.** It sends `location.pathname`: no query string (which often holds emails or tokens) and no fragment. For the referrer it sends only the host, and only on the first pageview of a page load, when it is another site.
- **Visitor identification is off by default** (`none`): nothing is stored on the visitor's device and events cannot be linked to each other. The website owner can choose:
  - `session`: a random id in `sessionStorage`, gone when the tab closes;
  - `local`: a random id in `localStorage`, renewed every 30 days.

  These are needed for visitor counts, conversion rates, funnels and experiments. Storing an identifier on a visitor's device may need consent where you operate (for example under the EU ePrivacy Directive). Decide that before you switch it on, and put the matching `data-identity="session"` or `"local"` attribute on the script tag. The server ignores a visitor id for websites set to `none`, whatever the script sends.

What the server stores per event: the event type, event name, page path, referrer host, the random visitor id (only with session or local), the time, and the website it belongs to. It does **not** store IP addresses. The client address is used only as a rate-limit key in `rate_limits`, which holds a SHA-256 of the key and is cleared when the window ends. It does not store user agents either; they are only checked to drop automated clients.

**Retention**: events and experiment exposures are deleted automatically after the website's retention period (default 180 days, 1 to 730), on the scheduler tick (about once a minute). **Delete collected data** removes everything collected for a website at once and keeps its settings.

Backups include collected events, like any other table. Old backups keep events that were deleted later.

## Collection endpoint

`POST /api/collect` accepts a JSON body up to 2 KB, sent as `text/plain` so browsers send it without a CORS preflight:

| Field | Meaning |
|---|---|
| `k` | site key |
| `t` | `pageview`, `event` or `exposure` |
| `u` | page path, starting with `/`, no query or fragment |
| `r` | referrer host (pageview only, optional) |
| `n` | event name (event) or variant (exposure) |
| `x` | experiment key (exposure) |
| `v` | visitor id (optional; ignored when identification is off) |

Checks, in order:
1. Size limit (413).
2. Do Not Track / Global Privacy Control (204, nothing stored).
3. Automated user agents (204, nothing stored).
4. 240 requests per minute per client address (429).
5. The payload is validated (400).
6. The site key must be known and enabled (404).
7. The `Origin` header must be one of the website's allowed origins (403, without CORS headers).
8. 3,000 events per minute per website (429).

Accepted requests get `204` with `Access-Control-Allow-Origin` set to the website's origin. They never get credentials. Rate limits use the shared database limiter, so they hold across web processes. `OPTIONS` answers a preflight only for origins that some enabled website accepts.

`GET /api/collect/script.js` serves the script with `Cross-Origin-Resource-Policy: cross-origin` and a one-hour cache.

## Funnels

A funnel counts visitors who reached step 1, then step 2 at the same time or later, and so on. Only events with a visitor id can be linked, so funnels need session or local identification. Up to 200,000 events per period are analysed; the page says so when a period has more.

## Experiments

An experiment has two variants and one goal. In your page:

```js
var v = window.sitesense ? sitesense.variant("hero-headline", ["control", "bold"]) : "control";
```

- **Assignment** is deterministic: `murmur3-finalizer(FNV-1a(key + ":" + visitorId)) mod 2`. The same visitor always gets the same variant, and different experiments split visitors independently. Plain FNV-1a was not enough: its lowest bit is the parity of the input, so every two-variant experiment would have split visitors the same way. A test caught this.
- The server **recomputes** the variant from the stored experiment and refuses an exposure that claims a different one. Only the first exposure per visitor is kept.
- A visitor **converts** when they reach the goal at or after their first exposure.
- **Starting** needs session or local identification, and room in the workspace's `experiments` budget. The budget is the number of experiments running at once, 2 by default, and is set on Policies & budgets.
- Visitors who opt out (DNT/GPC) or block the script always see the first variant and are not counted.

**Statistics.** SiteSense uses a pooled two-proportion z-test, two-sided, at the 5 % level, comparing B against A, and also shows a 95 % confidence interval of the difference (unpooled Wald). It reports **"not enough data"** until each variant has at least 100 visitors, with at least 10 who converted and 10 who did not; below that the normal approximation does not hold. A result that is not significant is described as "no statistically significant difference", never as "no effect". Looking at the result repeatedly and stopping as soon as it looks significant inflates false positives. SiteSense does not correct for that (no sequential testing), so decide the sample size before you start.

## Limits

- Two variants per experiment; one goal per experiment; no segments.
- No sequential or Bayesian analysis; no multiple-comparison correction across goals.
- No server-side or cookie-based cross-device identity, by design.
