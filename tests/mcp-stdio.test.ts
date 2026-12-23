/**
 * The real `sitesense mcp` command as a child process, spoken to over stdio by the SDK's client.
 * Uses a throwaway embedded database in a temp folder (the child runs in that folder, so no .env from
 * the repository is read). Verifies the wire protocol, key authentication, scopes and auditing.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import * as repo from "@sitesense/database";
import { removeDir } from "./fixtures/projects";
import { seedWorkspace } from "./helpers";

const ROOT = resolve(import.meta.dirname, "..");
let dir: string;
let dbUrl: string;
let ws: string;
let siteId: string;
let readKey: string;
let fullKey: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ss-mcp-stdio-"));
  dbUrl = `pglite://${join(dir, "db")}`;
  const h = await repo.openDatabase(dbUrl);
  await repo.migrate(h.db);
  const s = await seedWorkspace(h);
  ws = s.workspace.id;
  siteId = (await repo.createWebsite(h.db, ws, { projectId: s.project.id, url: "https://stdio.example/" })).id;
  readKey = (await repo.createApiKey(h.db, ws, "read", ["project.read"], s.user.id)).key;
  fullKey = (await repo.createApiKey(h.db, ws, "full", ["project.read", "audit.read", "crawl.run"], s.user.id)).key;
  await h.close();
}, 120_000);
afterAll(async () => { await removeDir(dir); });

function spawnClient(key: string | undefined) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", DATABASE_URL: dbUrl, SITESENSE_DATA_DIR: join(dir, "data") };
  if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  if (process.env.ESBUILD_BINARY_PATH) env.ESBUILD_BINARY_PATH = process.env.ESBUILD_BINARY_PATH;
  if (key) env.SITESENSE_API_KEY = key;
  const tsx = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", tsx, join(ROOT, "packages/cli/src/bin.ts"), "mcp"], env, cwd: dir, stderr: "pipe" });
  return { transport, client: new Client({ name: "stdio-e2e", version: "1.0.0" }) };
}

describe("sitesense mcp (stdio process)", () => {
  it("serves tools for the key's workspace and scopes, and audits each call", async () => {
    const { transport, client } = spawnClient(fullKey);
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe("sitesense");
    const sites = JSON.parse(((await client.callTool({ name: "websites_list", arguments: {} })).content[0] as { text: string }).text);
    expect(sites.map((s: { id: string }) => s.id)).toEqual([siteId]);
    const denied = await client.callTool({ name: "remediation_propose", arguments: { websiteId: siteId, ops: [{ kind: "set-title", path: "/", value: "x" }] } });
    expect(denied.isError).toBe(true);
    await client.close();
    // The child exits when stdin closes, releasing the embedded database.
    const h = await openWhenFree();
    const events = (await repo.listAuditEvents(h.db, ws, 50)).filter((e) => e.action === "mcp.tool");
    expect(events.map((e) => [e.target, (e.data as { outcome: string; transport: string }).outcome, (e.data as { transport: string }).transport]).sort())
      .toEqual([["mcp:remediation_propose", "denied", "stdio"], ["mcp:websites_list", "ok", "stdio"]]);
    await h.close();
  }, 120_000);

  it("a read-only key sees the read tool work and the crawl tool refused", async () => {
    const { transport, client } = spawnClient(readKey);
    await client.connect(transport);
    expect((await client.callTool({ name: "websites_list", arguments: {} })).isError).toBeFalsy();
    expect((await client.callTool({ name: "crawl_start", arguments: { websiteId: siteId } })).isError).toBe(true);
    await client.close();
    await (await openWhenFree()).close();
  }, 120_000);

  it("exits with an error and no protocol output when the key is missing or wrong", async () => {
    for (const key of [undefined, "ss_wrong-key"]) {
      const { transport, client } = spawnClient(key);
      await expect(client.connect(transport)).rejects.toThrow();
      await client.close().catch(() => {});
    }
    await (await openWhenFree()).close();
  }, 120_000);
});

/** The embedded database allows one process; wait until the child has released it. */
async function openWhenFree(): Promise<repo.DbHandle> {
  for (let i = 0; ; i++) {
    try { return await repo.openDatabase(dbUrl); } catch (e) {
      if (i > 100 || !(e instanceof repo.DatabaseLockedError)) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
