# REST API

The base path is `/api/v1`, and the machine-readable document is at `/api/v1/openapi.json`. Authenticate with `Authorization: Bearer <key>`, using a key created under Settings → API keys. A signed-in browser session also works, for downloads. Errors use the shape `{ "error": { "code", "message" } }`.

The same API keys also work for the MCP endpoint at `/api/mcp`; see [mcp.md](mcp.md).

| Method | Path | Scope | Description |
|---|---|---|---|
| GET | `/websites` | `project.read` | Websites in the key's workspace. |
| POST | `/websites/{id}/crawls` | `crawl.run` | Proposes a crawl through AutoPilot. Returns the action, which may be `queued` or `awaiting_approval` depending on policy. |
| GET | `/actions/{id}` | `project.read` | Action state, result and lifecycle events. |
| GET | `/crawls` | `audit.read` | Crawls, newest first. |
| GET | `/crawls/{id}/findings` | `audit.read` | Findings. Filters: `severity`, `state`. Add `format=csv` for CSV. |
| GET | `/crawls/{id}/sitemap.xml` | `audit.read` | XML sitemap of indexable 200 pages from the crawl. |
| GET | `/plugins` | `integration.manage` | Instance-wide: each process's plugin decisions (trusted, isolated, refused, and why), integrity, capabilities and isolated-plugin health. No file paths. See [plugins.md](plugins.md#health). |
| GET | `/api/health` | none | `{ "ok": true }` (200) or `{ "ok": false }` (503). Details of the database, queue and worker checks only for signed-in users and the recovery supervisor (which sends a token derived from `SITESENSE_SECRET_KEY`). |

Status codes:

| Code | `error.code` | When |
|---|---|---|
| 400 | `invalid_id`, `invalid_parameter` | A path id is not a UUID, or a query value is not one of the documented values. Unknown values are rejected, never ignored. |
| 401 | `unauthorized` | No key, or the key is unknown or revoked. |
| 403 | `forbidden` | The key lacks the endpoint's scope. On `POST /websites/{id}/crawls`, a 403 with a `data` body instead means AutoPilot policy refused the crawl; `data.authorization.reasons` says why. |
| 404 | `not_found` | The resource does not exist in the key's workspace. Resources of other workspaces are reported the same way. |
| 429 | `rate_limited` | More than 120 requests in a minute with one key, or too many requests with invalid keys from one address (30 per 10 minutes) or from everywhere (1000 per 10 minutes). `Retry-After` gives the seconds to wait. |

CSV cells starting with `=`, `+`, `-`, `@`, tab or carriage return are prefixed with `'`, so spreadsheets do not run them as formulas.

Limits are 120 requests per minute per key. Exceeding them returns `429` with `Retry-After`. Limits are stored in the database and shared by all web processes.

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
- **Rate:** at most 60 delivery attempts per minute per webhook, across all workers; more wait in the queue.
- **Duplicates:** use `X-SiteSense-Delivery` to drop duplicates. Delivery is at least once, so a retry after a timeout can arrive twice.

## Email notifications

Owners and admins add SMTP connections under Settings → Email. Each subscribed notification becomes one plain-text email (UTF-8) to the connection's recipients (at most 10), with these headers:

```
Subject: [SiteSense] <notification title>
Auto-Submitted: auto-generated
X-SiteSense-Event: notification.action
X-SiteSense-Delivery: <delivery id>
```

- **Security:** STARTTLS (587) or implicit TLS (465), with the server certificate verified. A password is only ever sent over TLS; when STARTTLS is chosen and the server does not offer it, SiteSense stops instead of continuing unencrypted. Plain SMTP is allowed only for a server on a private network, and without sign-in. Sign-in uses AUTH PLAIN or LOGIN.
- **Retries:** temporary failures (no connection, timeouts, 4xx replies) are retried until 5 attempts. Permanent refusals (5xx replies, refused sign-in) are recorded as failed at once.
- **Address checks:** the server name must resolve to public addresses unless "Allow private network" is ticked, and SiteSense connects to the address it checked.
- **Rate:** at most 20 emails (attempts) per minute per connection, across all workers; more wait in the queue.
- **Auto-disable:** after 20 failed emails in a row the connection is switched off. Turning it back on resets the count.
- **Health:** "Check connection" connects, starts TLS and signs in (it sends no mail), then reports that together with the last delivery result.
