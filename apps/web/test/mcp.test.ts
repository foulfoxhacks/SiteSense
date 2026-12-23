/**
 * MCP server, driven by the official SDK client in-process: over stdio code paths (serveStdio with an
 * in-memory transport) and over Streamable HTTP through the real /api/mcp route handler (custom fetch,
 * no network). Covers authentication, scopes, auditing, workspace isolation and the absence of any
 * approval tool. Remediation proposals use a temporary copy of the static fixture project.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as repo from "@sitesense/database";
import { saveSiteConnection } from "@sitesense/autopilot";
import { createSiteSenseMcpServer, startStdioServer, TOOLS } from "@sitesense/mcp";
import { freshDb, seedWorkspace } from "../../../tests/helpers";
import { copyProject, hashTree, PROJECTS_DIR, removeDir } from "../../../tests/fixtures/projects";

vi.mock("@/lib/auth", () => ({ getSession: async () => null }));

const KEY = "mcp-test-secret-key-0123456789abcdef0123456789";
const g = globalThis as unknown as { __sitesenseDb?: Promise<repo.DbHandle> };
const prev = { key: process.env.SITESENSE_SECRET_KEY, roots: process.env.SITESENSE_ADAPTER_ROOTS };
let h: repo.DbHandle;
let base: string;
let fixtureHash: string;
const route = await import("@/app/api/mcp/route");
const ALL = ["project.read", "project.write", "crawl.run", "audit.read", "action.approve", "action.execute", "report.export"];
const ENDPOINT = "http://sitesense.test/api/mcp";

async function setup() {
  const s = await seedWorkspace(h);
  const site = await repo.createWebsite(h.db, s.workspace.id, { projectId: s.project.id, url: `https://${s.workspace.id.slice(0, 8)}.example/` });
  const crawl = await repo.createCrawl(h.db, s.workspace.id, site.id, site.url);
  await repo.updateCrawl(h.db, s.workspace.id, crawl.id, { status: "succeeded", finishedAt: new Date() });
  await repo.saveFindings(h.db, s.workspace.id, site.id, crawl.id, [{ checkId: "meta.title-missing", category: "metadata", severity: "high", title: "Page has no title", fingerprint: `meta.title-missing:${site.url}`, affectedUrls: [site.url], evidence: { title: null }, remediation: "Add a title." }]);
  const { key } = await repo.createApiKey(h.db, s.workspace.id, "all", ALL, s.user.id);
  return { s, ws: s.workspace.id, site, crawl, key };
}
let A: Awaited<ReturnType<typeof setup>>;
let B: Awaited<ReturnType<typeof setup>>;

beforeAll(async () => {
  fixtureHash = await hashTree(PROJECTS_DIR);
  base = await mkdtemp(join(tmpdir(), "ss-mcp-"));
  await mkdir(join(base, "sites"));
  process.env.SITESENSE_SECRET_KEY = KEY;
  process.env.SITESENSE_ADAPTER_ROOTS = join(base, "sites");
  h = await freshDb();
  g.__sitesenseDb = Promise.resolve(h);
  A = await setup();
  B = await setup();
});
afterAll(async () => {
  g.__sitesenseDb = undefined;
  await h.close();
  await removeDir(base);
  if (prev.key === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = prev.key;
  if (prev.roots === undefined) delete process.env.SITESENSE_ADAPTER_ROOTS; else process.env.SITESENSE_ADAPTER_ROOTS = prev.roots;
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

/** Client connected through the stdio server code path (serveStdio) over an in-memory pair. */
async function stdioClient(key: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = await startStdioServer(h.db, key, { secretKey: KEY, transport: serverSide });
  const client = new Client({ name: "sitesense-test", version: "1.0.0" });
  await client.connect(clientSide);
  return { client, close: async () => { await client.close(); await handle.close(); } };
}

/** Client connected over Streamable HTTP to the real route handler; `fetch` never leaves the process. */
async function httpClient(key: string | null, extraHeaders: Record<string, string> = {}) {
  const seen: number[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const r = new Request(input, init);
    const headers = new Headers(r.headers);
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    const body = ["GET", "HEAD"].includes(r.method) ? undefined : await r.text();
    const req = new Request(r.url, { method: r.method, headers, body });
    const fn = r.method === "POST" ? route.POST : r.method === "DELETE" ? route.DELETE : route.GET;
    const res = await fn(req);
    seen.push(res.status);
    return res;
  };
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), { fetch: fetchImpl, requestInit: key ? { headers: { authorization: `Bearer ${key}` } } : undefined });
  const client = new Client({ name: "sitesense-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, seen, close: () => client.close() };
}

const json = (r: { content: unknown[] }) => JSON.parse((r.content[0] as { text: string }).text);
const mcpAudit = async (ws: string) => (await repo.listAuditEvents(h.db, ws, 500)).filter((e) => e.action === "mcp.tool");

describe("stdio transport", () => {
  it("refuses to start without a valid key", async () => {
    await expect(startStdioServer(h.db, "ss_not-a-key", { transport: InMemoryTransport.createLinkedPair()[1] })).rejects.toThrow(/invalid or revoked/);
  });

  it("lists exactly the documented tools, none of which approves anything", async () => {
    const c = await stdioClient(A.key);
    const { tools } = await c.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(tools.some((t) => /approv|reject|apply|rollback|publish/i.test(t.name))).toBe(false);
    for (const t of tools) {
      const spec = TOOLS.find((x) => x.name === t.name)!;
      expect(t.annotations?.readOnlyHint).toBe(!spec.mutates);
      expect(t.description).toContain(`Requires scope ${spec.permission}`);
    }
    expect(c.client.getServerVersion()?.name).toBe("sitesense");
    await c.close();
  });

  it("reads the key's own workspace only, and audits every call", async () => {
    const c = await stdioClient(A.key);
    const before = (await mcpAudit(A.ws)).length;
    const sites = json(await c.client.callTool({ name: "websites_list", arguments: {} }));
    expect(sites.map((s: { id: string }) => s.id)).toEqual([A.site.id]);
    const crawls = json(await c.client.callTool({ name: "crawls_list", arguments: {} }));
    expect(crawls.map((x: { id: string }) => x.id)).toEqual([A.crawl.id]);
    const f = json(await c.client.callTool({ name: "findings_list", arguments: { crawlId: A.crawl.id } }));
    expect(f.findings.map((x: { checkId: string }) => x.checkId)).toEqual(["meta.title-missing"]);
    // Another workspace's ids are not found, not leaked.
    const other = await c.client.callTool({ name: "findings_list", arguments: { crawlId: B.crawl.id } });
    expect(other.isError).toBe(true);
    expect(json(other).error).toBe("Crawl not found.");
    const otherSite = await c.client.callTool({ name: "keywords_report", arguments: { websiteId: B.site.id } });
    expect(json(otherSite).error).toBe("Website not found.");
    // Honest empty states, not invented data.
    expect(json(await c.client.callTool({ name: "keywords_report", arguments: { websiteId: A.site.id } })).note).toMatch(/No Search Console data/);
    expect(json(await c.client.callTool({ name: "rankings_movements", arguments: { websiteId: A.site.id } })).movements).toEqual([]);
    expect(json(await c.client.callTool({ name: "conversions_overview", arguments: { websiteId: A.site.id } })).note).toMatch(/not set up/);
    const audits = await mcpAudit(A.ws);
    expect(audits.length - before).toBe(8);
    expect(audits.every((e) => e.actorKind === "api_key")).toBe(true);
    expect(audits.map((e) => (e.data as { outcome: string }).outcome)).toContain("error");
    expect((await mcpAudit(B.ws)).length).toBe(0);
    await c.close();
  });

  it("enforces scopes per tool and audits refusals", async () => {
    const { key, record } = await repo.createApiKey(h.db, A.ws, "read only", ["project.read"], A.s.user.id);
    const c = await stdioClient(key);
    expect((await c.client.callTool({ name: "websites_list", arguments: {} })).isError).toBeFalsy();
    for (const name of ["crawls_list", "findings_list", "crawl_start", "remediation_propose"]) {
      const args = name === "findings_list" ? { crawlId: A.crawl.id } : name === "crawls_list" ? {} : name === "crawl_start" ? { websiteId: A.site.id } : { websiteId: A.site.id, ops: [{ kind: "set-title", path: "/", value: "X" }] };
      const r = await c.client.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(json(r).error).toMatch(/lacks scope/);
    }
    const denied = (await mcpAudit(A.ws)).filter((e) => e.actorId === record.id && (e.data as { outcome: string }).outcome === "denied");
    expect(denied.map((e) => e.target).sort()).toEqual(["mcp:crawl_start", "mcp:crawls_list", "mcp:findings_list", "mcp:remediation_propose"]);
    expect(await h.db.select().from(repo.schema.actions).where(eq(repo.schema.actions.workspaceId, A.ws))).toHaveLength(0);
    await c.close();
  });

  it("internal errors are audited in full but reach the client only as \"Internal error\"", async () => {
    // A database whose reads fail with a message that must not leak (writes, used by the audit log, work).
    const broken = new Proxy(h.db, { get: (t, p) => p === "select" ? () => { throw new Error("connect ECONNREFUSED db-internal-host:5432"); } : Reflect.get(t, p, t) });
    const server = createSiteSenseMcpServer(broken, { workspaceId: A.ws, keyId: "k-broken", scopes: ALL }, { transport: "stdio" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "sitesense-test", version: "1.0.0" });
    await client.connect(clientSide);
    const r = await client.callTool({ name: "websites_list", arguments: {} });
    expect(r.isError).toBe(true);
    expect(json(r)).toEqual({ error: "Internal error" });
    const [e] = (await mcpAudit(A.ws)).filter((x) => x.actorId === "k-broken");
    expect(e!.data).toMatchObject({ outcome: "error", error: expect.stringContaining("ECONNREFUSED") });
    await client.close();
    await server.close();
  });

  it("a revoked key stops working on the next connection", async () => {
    const { key, record } = await repo.createApiKey(h.db, A.ws, "to revoke", ["project.read"], A.s.user.id);
    await repo.revokeApiKey(h.db, A.ws, record.id);
    await expect(stdioClient(key)).rejects.toThrow(/invalid or revoked/);
  });
});

describe("action tools", () => {
  it("crawl_start goes through AutoPilot policy and never runs a crawl itself", async () => {
    const c = await stdioClient(A.key);
    const r = json(await c.client.callTool({ name: "crawl_start", arguments: { websiteId: A.site.id } }));
    expect(r.actionId).toBeTruthy();
    const [a] = await h.db.select().from(repo.schema.actions).where(and(eq(repo.schema.actions.workspaceId, A.ws), eq(repo.schema.actions.id, r.actionId)));
    expect(a!.trigger).toBe("api");
    expect(r.authorization).toBeTruthy();
    expect((await repo.listCrawls(h.db, A.ws, A.site.id, 10)).length).toBe(1);
    await c.close();
  });

  it("remediation_propose stores a plan awaiting approval and writes nothing", async () => {
    const root = await copyProject("static-site", join(base, "sites"));
    const site = await repo.createWebsite(h.db, A.ws, { projectId: A.s.project.id, url: "http://127.0.0.1:9/" , allowPrivateNetwork: true });
    await saveSiteConnection(h.db, A.ws, { id: A.s.user.id, role: "owner", name: "Owner" }, { websiteId: site.id, kind: "static", root, liveVerify: false }, { secretKey: KEY });
    const original = await hashTree(root);
    const c = await stdioClient(A.key);
    const r = json(await c.client.callTool({ name: "remediation_propose", arguments: { websiteId: site.id, ops: [{ kind: "set-title", path: "/", value: "Proposed by an agent" }] } }));
    expect(r.status).toBe("awaiting_approval");
    expect(r.edits.length).toBe(1);
    expect(r.note).toMatch(/must approve/);
    const row = await repo.getRemediation(h.db, A.ws, r.id);
    expect(row!.status).toBe("awaiting_approval");
    expect(await repo.listRemediationApprovals(h.db, A.ws, r.id)).toHaveLength(0);
    expect(await hashTree(root)).toBe(original);
    const bad = await c.client.callTool({ name: "remediation_propose", arguments: { websiteId: site.id, ops: [{ kind: "rm-rf", path: "/" }] } });
    expect(bad.isError).toBe(true);
    const list = json(await c.client.callTool({ name: "remediations_list", arguments: { websiteId: site.id } }));
    expect(list.map((x: { id: string }) => x.id)).toEqual([r.id]);
    await c.close();
  });
});

describe("Streamable HTTP transport", () => {
  it("serves the tools to a client with a Bearer API key and audits with transport http", async () => {
    const c = await httpClient(B.key);
    const { tools } = await c.client.listTools();
    expect(tools.length).toBe(TOOLS.length);
    const sites = json(await c.client.callTool({ name: "websites_list", arguments: {} }));
    expect(sites.map((s: { id: string }) => s.id)).toEqual([B.site.id]);
    const audits = await mcpAudit(B.ws);
    expect((audits[0]!.data as { transport: string }).transport).toBe("http");
    expect(c.client.getNegotiatedProtocolVersion()).toBeTruthy();
    await c.close();
  });

  it("refuses requests without a key, with a bad key, or from another origin", async () => {
    await expect(httpClient(null)).rejects.toThrow();
    await expect(httpClient("ss_wrong")).rejects.toThrow();
    await expect(httpClient(B.key, { origin: "https://evil.example" })).rejects.toThrow();
    const res = await route.POST(new Request(ENDPOINT, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/);
    const big = await route.POST(new Request(ENDPOINT, { method: "POST", headers: { authorization: `Bearer ${B.key}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", pad: "x".repeat(1024 * 1024) }) }));
    expect(big.status).toBe(413);
    const cookieOnly = await route.POST(new Request(ENDPOINT, { method: "POST", headers: { cookie: "sitesense_session=anything", "content-type": "application/json" }, body: "{}" }));
    expect(cookieOnly.status).toBe(401);
  });

  it("checks scopes on every request, not once per connection", async () => {
    const { key, record } = await repo.createApiKey(h.db, B.ws, "narrowed", ["project.read", "audit.read"], B.s.user.id);
    const c = await httpClient(key);
    expect((await c.client.callTool({ name: "crawls_list", arguments: {} })).isError).toBeFalsy();
    await h.db.update(repo.schema.apiKeys).set({ scopes: ["project.read"] }).where(eq(repo.schema.apiKeys.id, record.id));
    const r = await c.client.callTool({ name: "crawls_list", arguments: {} });
    expect(r.isError).toBe(true);
    await repo.revokeApiKey(h.db, B.ws, record.id);
    await expect(c.client.callTool({ name: "websites_list", arguments: {} })).rejects.toThrow();
    await c.close();
  });
});
