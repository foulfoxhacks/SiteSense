# MCP server

SiteSense includes a [Model Context Protocol](https://modelcontextprotocol.io) server, so AI assistants and agents can read your SiteSense data and request work. Requested work goes through the same policies and approvals as everything else.

## What it can do

| Tool | Scope needed | What it does |
|---|---|---|
| `websites_list` | project.read | Websites in the workspace |
| `crawls_list` | audit.read | Recent crawls, optionally for one website |
| `findings_list` | audit.read | Audit findings of a crawl, with evidence |
| `keywords_report` | audit.read | Search Console queries and pages (stored data only) |
| `rankings_movements` | audit.read | Queries whose position moved in the last 7 days |
| `conversions_overview` | audit.read | First-party pageviews, events, visitors and goals |
| `remediations_list` | audit.read | Proposed and applied website changes |
| `crawl_start` | crawl.run | Requests a crawl. AutoPilot policies decide whether it runs, waits for approval or is refused. |
| `remediation_propose` | project.write | Plans a typed website change and stores its exact diff. **It is applied only after an owner or admin approves it in SiteSense.** |

There is no tool that approves, applies, rolls back or publishes anything. API keys cannot hold those permissions.

When there is no data (no Search Console connection, no conversion tracking), tools say so. They never return estimates.

## Authentication

Create an API key in **Settings → API keys** with only the scopes the assistant needs. The key decides the workspace and what the tools may do. Each call is checked again, so revoking a key or removing a scope takes effect on the next call.

Every tool call is recorded in the audit log (action `mcp.tool`), including refused calls.

## Connecting

**Over HTTP** (Streamable HTTP): `https://your-sitesense/api/mcp`, with the header `Authorization: Bearer ss_...`. Browser requests from other sites are refused.

**Over stdio**: run `sitesense mcp` with `SITESENSE_API_KEY=ss_...` in its environment. With the embedded database, stop SiteSense first or use the HTTP endpoint (the embedded database allows one process at a time). With PostgreSQL both can run together.

Example client configuration (the exact format depends on your client):

```json
{ "command": "sitesense", "args": ["mcp"], "env": { "SITESENSE_API_KEY": "ss_..." } }
```

SiteSense does not register itself with any client; you add it.
