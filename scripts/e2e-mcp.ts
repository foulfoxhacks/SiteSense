/**
 * End-to-end check of the MCP server from a separate client process, with the official MCP client SDK:
 *  - Streamable HTTP against a RUNNING SiteSense web server (`/api/mcp` over the network);
 *  - stdio against `sitesense mcp` started as a child process.
 * Both share one PostgreSQL database (DATABASE_URL), which this script seeds with a new workspace,
 * a website and API keys. Checks: the tool list (and that nothing approves, applies, rolls back or
 * publishes), read tools return the workspace's data, scopes are enforced per call, requests without a
 * key, with a wrong key or from another origin are refused, revocation applies to the next request,
 * and each call is audited with its transport.
 *
 *   DATABASE_URL=postgres://... SITESENSE_SECRET_KEY=... tsx scripts/e2e-mcp.ts --url http://127.0.0.1:3100
 *
 * Exit code 0 when every check passed. Only talks to the given SiteSense server and its own child.
 */
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import * as repo from "@sitesense/database";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const base = arg("url");
const dbUrl = process.env.DATABASE_URL ?? "";
if (!base || !dbUrl.startsWith("postgres")) {
  process.stderr.write("usage: DATABASE_URL=postgres://... tsx scripts/e2e-mcp.ts --url http://127.0.0.1:<port>\n");
  process.exit(2);
}
const endpoint = new URL("/api/mcp", base);
const ROOT = resolve(import.meta.dirname, "..");
const EXPECTED = ["conversions_overview", "crawl_start", "crawls_list", "findings_list", "keywords_report", "rankings_movements", "remediation_propose", "remediations_list", "websites_list"];

let ok = true;
const check = (cond: boolean, msg: string) => { process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${msg}\n`); ok &&= cond; };
const text = (r: { content?: unknown }) => ((r.content as Array<{ text?: string }> | undefined)?.[0]?.text) ?? "";
const json = (r: { content?: unknown }) => JSON.parse(text(r));

const h = await repo.openDatabase(dbUrl);
await repo.migrate(h.db);
const stamp = Date.now().toString(36);
const b = await repo.bootstrap(h.db, { organization: "MCP e2e", workspace: `MCP e2e ${stamp}`, email: `mcp-e2e-${stamp}@example.test`, name: "MCP e2e", password: "mcp e2e password 123" });
const ws = b.workspace.id;
const project = await repo.createProject(h.db, ws, "MCP e2e");
const site = await repo.createWebsite(h.db, ws, { projectId: project.id, url: `https://mcp-e2e-${stamp}.example/` });
const readKey = await repo.createApiKey(h.db, ws, "mcp read", ["project.read", "audit.read"], b.user.id);
const crawlKey = await repo.createApiKey(h.db, ws, "mcp crawl", ["project.read", "audit.read", "crawl.run"], b.user.id);

async function http(key: string | null, headers: Record<string, string> = {}) {
  const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } } });
  const client = new Client({ name: "sitesense-e2e-http", version: "1.0.0" });
  await client.connect(transport);
  return client;
}
const refused = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch { return true; } };

// ---- Streamable HTTP against the running server ------------------------------------------------
{
  const raw = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  check(raw.status === 401 && /Bearer/.test(raw.headers.get("www-authenticate") ?? ""), `HTTP without a key: ${raw.status} with www-authenticate`);
  check(await refused(() => http(null)), "HTTP client without a key cannot connect");
  check(await refused(() => http("ss_not-a-real-key")), "HTTP client with a wrong key cannot connect");
  check(await refused(() => http(readKey.key, { origin: "https://evil.example" })), "HTTP request from another origin is refused");

  const c = await http(readKey.key);
  check(c.getServerVersion()?.name === "sitesense", `server name ${c.getServerVersion()?.name}, protocol ${c.getNegotiatedProtocolVersion()}`);
  const names = (await c.listTools()).tools.map((t) => t.name).sort();
  check(JSON.stringify(names) === JSON.stringify(EXPECTED), `tool list over HTTP: ${names.join(", ")}`);
  check(!names.some((n) => /approve|apply|rollback|roll_back|publish|delete|revoke/i.test(n)), "no tool approves, applies, rolls back, publishes or deletes");
  const sites = json(await c.callTool({ name: "websites_list", arguments: {} })) as Array<{ id: string }>;
  check(sites.length === 1 && sites[0]!.id === site.id, "websites_list returns exactly this workspace's website");
  const crawls = await c.callTool({ name: "crawls_list", arguments: { websiteId: site.id } });
  check(!crawls.isError, "crawls_list (audit.read) answers");
  const rem = await c.callTool({ name: "remediations_list", arguments: { websiteId: site.id } });
  check(!rem.isError && Array.isArray(json(rem)), "remediations_list answers with a list");
  const denied = await c.callTool({ name: "crawl_start", arguments: { websiteId: site.id } });
  check(denied.isError === true, "crawl_start refused for a key without crawl.run");
  const foreign = await c.callTool({ name: "crawls_list", arguments: { websiteId: "00000000-0000-4000-8000-000000000000" } });
  check(foreign.isError === true || JSON.stringify(json(foreign)) === "[]", "unknown website id yields nothing");
  await repo.revokeApiKey(h.db, ws, readKey.record.id);
  check(await refused(() => c.callTool({ name: "websites_list", arguments: {} })), "revoking the key refuses the next request on the open connection");
  await c.close().catch(() => undefined);

  const c2 = await http(crawlKey.key);
  const started = await c2.callTool({ name: "crawl_start", arguments: { websiteId: site.id } });
  check(!started.isError, `crawl_start with crawl.run goes through AutoPilot: ${text(started).slice(0, 120)}`);
  await c2.close().catch(() => undefined);
  const actionId = started.isError ? null : (json(started) as { actionId?: string }).actionId;
  const action = actionId ? await repo.getAction(h.db, ws, actionId) : null;
  check(action?.actionType === "crawl.website" && JSON.stringify(action.input).includes(site.id), `the crawl request is AutoPilot action ${actionId} (${action?.status}) in this workspace`);
}

// ---- stdio: `sitesense mcp` as a child process ---------------------------------------------------
function stdio(key: string | undefined) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", DATABASE_URL: dbUrl };
  for (const k of ["SYSTEMROOT", "ESBUILD_BINARY_PATH", "TEMP", "TMP", "HOME", "SITESENSE_SECRET_KEY"]) if (process.env[k]) env[k] = process.env[k]!;
  if (key) env.SITESENSE_API_KEY = key;
  const tsx = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", tsx, join(ROOT, "packages/cli/src/bin.ts"), "mcp"], env, cwd: ROOT, stderr: "pipe" });
  return { transport, client: new Client({ name: "sitesense-e2e-stdio", version: "1.0.0" }) };
}
{
  const s = stdio(crawlKey.key);
  await s.client.connect(s.transport);
  const names = (await s.client.listTools()).tools.map((t) => t.name).sort();
  check(JSON.stringify(names) === JSON.stringify(EXPECTED), "tool list over stdio matches HTTP");
  const sites = json(await s.client.callTool({ name: "websites_list", arguments: {} })) as Array<{ id: string }>;
  check(sites.length === 1 && sites[0]!.id === site.id, "stdio websites_list returns this workspace's website (beside the running web server, on PostgreSQL)");
  await s.client.close();
  const none = stdio(undefined);
  check(await refused(() => none.client.connect(none.transport)), "stdio without SITESENSE_API_KEY exits without serving");
  await none.client.close().catch(() => undefined);
}

// ---- audit trail ---------------------------------------------------------------------------------
const audits = (await repo.listAuditEvents(h.db, ws, 200)).filter((e) => e.action === "mcp.tool");
const by = (transport: string, outcome: string) => audits.filter((e) => (e.data as { transport: string; outcome: string }).transport === transport && (e.data as { outcome: string }).outcome === outcome).length;
check(by("http", "ok") >= 4 && by("http", "denied") >= 1, `HTTP calls audited (ok ${by("http", "ok")}, denied ${by("http", "denied")})`);
check(by("stdio", "ok") >= 1, `stdio calls audited (ok ${by("stdio", "ok")})`);

await h.close();
process.stdout.write(ok ? "ALL PASSED\n" : "SOME CHECKS FAILED\n");
process.exit(ok ? 0 : 1);
