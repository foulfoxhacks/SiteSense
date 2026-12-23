# REST API

The base path is `/api/v1`, and the machine-readable document is at `/api/v1/openapi.json`. Authenticate with `Authorization: Bearer <key>`, using a key created under Settings → API keys. A signed-in browser session also works, for downloads. Errors use the shape `{ "error": { "code", "message" } }`.

| Method | Path | Scope | Description |
|---|---|---|---|
| GET | `/websites` | `project.read` | Websites in the key's workspace. |
| POST | `/websites/{id}/crawls` | `crawl.run` | Proposes a crawl through AutoPilot. Returns the action, which may be `queued` or `awaiting_approval` depending on policy. |
| GET | `/actions/{id}` | `project.read` | Action state, result and lifecycle events. |
| GET | `/crawls` | `audit.read` | Crawls, newest first. |
| GET | `/crawls/{id}/findings` | `audit.read` | Findings. Filters: `severity`, `state`. Add `format=csv` for CSV. |
| GET | `/crawls/{id}/sitemap.xml` | `audit.read` | XML sitemap of indexable 200 pages from the crawl. |
| GET | `/api/health` | none | Health of the database, queue and worker. |

Limits are 120 requests per minute per key. Exceeding them returns `429` with `Retry-After`.

```sh
curl -H "Authorization: Bearer $SITESENSE_KEY" http://localhost:3000/api/v1/websites
curl -X POST -H "Authorization: Bearer $SITESENSE_KEY" http://localhost:3000/api/v1/websites/<id>/crawls
```

## Webhooks

Owners and admins add endpoints under Settings → Webhooks. For each subscribed notification, SiteSense sends:

```http
POST <your endpoint>
Content-Type: application/json
User-Agent: SiteSense-Webhooks/0.1
X-SiteSense-Event: notification.action
X-SiteSense-Delivery: <delivery id>
X-SiteSense-Timestamp: <unix seconds>
X-SiteSense-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">

{"id":"<delivery id>","event":"notification.action","workspaceId":"…","occurredAt":"…","data":{"id":"…","kind":"action","severity":"info","title":"…","body":"…","link":"/app/automation/…","createdAt":"…"}}
```

Verify before trusting the body. Compute the HMAC over the raw bytes, compare in constant time, and reject timestamps more than 5 minutes old:

```js
import { verifyWebhookSignature } from "@sitesense/core"; // or reimplement: HMAC-SHA256(secret, `${ts}.${body}`)
const ok = verifyWebhookSignature(secret, req.headers["x-sitesense-timestamp"], req.headers["x-sitesense-signature"], rawBody);
```

- **Success** is any 2xx answer within 10 seconds.
- **Retries:** anything else is retried until 5 attempts have been made, waiting 10 s, 20 s, 40 s and 80 s between them.
- **Redirects** are treated as failures and never followed.
- **Address checks:** private, loopback and metadata addresses are refused unless the webhook was created with "Allow private network".
- **Auto-disable:** after 20 failed deliveries in a row, the webhook is switched off. Turning it back on resets the count.
- **Duplicates:** use `X-SiteSense-Delivery` to drop duplicates. Delivery is at least once, so a retry after a timeout can arrive twice.
