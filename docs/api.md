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

There are no webhooks yet.
