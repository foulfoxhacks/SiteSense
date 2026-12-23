/**
 * Plugin SDK: loading from a local folder, the example plugin in examples/plugins, registration of
 * audit checks, providers and adapters, and isolation of failures (one bad plugin or check never stops
 * the others or the built-in audit). The example check runs on a real crawl of a temporary copy of the
 * static fixture project served on 127.0.0.1.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crawl, type CrawlResult } from "@sitesense/crawling";
import { runAudit, registerAuditCheck, listAuditChecks } from "@sitesense/site-audit";
import { getAdapterFactory, startStaticServer, type StaticServer } from "@sitesense/adapters";
import { getProvider } from "@sitesense/integrations";
import { readdir } from "node:fs/promises";
import { runAuditAsync } from "@sitesense/site-audit";
import { hashPluginFiles, isolationSupport, listLoadedPlugins, loadPlugins as loadWithPolicy, parsePolicy, PLUGIN_TRUST_WARNING, treeHash, unloadPlugins } from "@sitesense/plugins";
import { copyProject, hashTree, PROJECTS_DIR, removeDir } from "./fixtures/projects";
import * as repo from "@sitesense/database";
import { startPluginStatusReporting } from "@sitesense/autopilot";
import { freshDb } from "./helpers";

const EXAMPLE = resolve(import.meta.dirname, "../examples/plugins/placeholder-text");
let base: string;
let fixtureHash: string;
let server: StaticServer;
let result: CrawlResult;

beforeAll(async () => {
  fixtureHash = await hashTree(PROJECTS_DIR);
  base = await mkdtemp(join(tmpdir(), "ss-plugins-"));
  const site = await copyProject("static-site", base);
  const about = join(site, "about.html");
  await writeFile(about, (await readFile(about, "utf8")).replace("<head>", "<head><title>Lorem ipsum</title>"));
  await writeFile(join(site, "robots.txt"), "User-agent: *\nAllow: /\n");
  server = await startStaticServer(site);
  result = await crawl({ startUrl: `${server.url}/`, maxPages: 20, maxDepth: 5, concurrency: 2, perHostDelayMs: 0, allowPrivateNetwork: true, checkExternalLinks: false, retries: 0, timeoutMs: 10_000 });
});
afterEach(() => unloadPlugins());
afterAll(async () => {
  await server.close();
  await removeDir(base);
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

/**
 * These tests cover trusted (in-process) plugins, which since cycle 31 need an administrator to mark
 * them trusted and pin their files' hash. This loads every subfolder of `dir` that way.
 */
async function loadPlugins(dir: string) {
  const plugins: Record<string, { trusted: true; sha256: string }> = {};
  for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (d.isDirectory()) plugins[d.name] = { trusted: true, sha256: treeHash(await hashPluginFiles(join(dir, d.name))) };
  }
  return loadWithPolicy(dir, { policy: parsePolicy({ plugins }) });
}

async function pluginDir(plugins: Record<string, Record<string, string>>) {
  const dir = await mkdtemp(join(base, "dir-"));
  for (const [name, files] of Object.entries(plugins)) {
    await mkdir(join(dir, name));
    for (const [f, body] of Object.entries(files)) await writeFile(join(dir, name, f), body);
  }
  return dir;
}

describe("example plugin", () => {
  it("loads from a plugin folder and adds its finding to a real audit", async () => {
    const dir = await mkdtemp(join(base, "dir-"));
    await cp(EXAMPLE, join(dir, "placeholder-text"), { recursive: true });
    const builtIn = runAudit(result);
    expect(builtIn.some((f) => f.checkId.startsWith("plugin."))).toBe(false);
    const [p] = await loadPlugins(dir);
    expect(p).toMatchObject({ name: "placeholder-text", version: "1.0.0", error: null, checks: ["plugin.placeholder-text.title"] });
    const after = runAudit(result);
    const mine = after.filter((f) => f.checkId === "plugin.placeholder-text.title");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.affectedUrls).toEqual([`${server.url}/about`]);
    expect(mine[0]!.category).toBe("content");
    expect(mine[0]!.evidence).toEqual({ text: ["Lorem ipsum"] });
    // Built-in findings are unchanged by the plugin.
    expect(after.filter((f) => !f.checkId.startsWith("plugin.")).map((f) => f.fingerprint).sort()).toEqual(builtIn.map((f) => f.fingerprint).sort());
    unloadPlugins();
    expect(runAudit(result).some((f) => f.checkId.startsWith("plugin."))).toBe(false);
  });

  it("runs isolated by default (untrusted) and finds the same placeholder on the same crawl", async () => {
    const dir = await mkdtemp(join(base, "dir-"));
    await cp(EXAMPLE, join(dir, "placeholder-text"), { recursive: true });
    const [p] = await loadWithPolicy(dir, { policy: parsePolicy({ allowUnsigned: true, allowWeakNetworkIsolation: !isolationSupport().nativeNetworkDenial }) });
    expect(p).toMatchObject({ name: "placeholder-text", mode: "isolated", error: null, checks: ["plugin.placeholder-text.title"], capabilities: { granted: ["crawl.read", "findings.emit"], denied: [] } });
    // The synchronous audit does not run isolated checks; the asynchronous one (used by crawl analysis,
    // previews and remediation checks) does.
    expect(runAudit(result).some((f) => f.checkId.startsWith("plugin."))).toBe(false);
    const mine = (await runAuditAsync(result)).filter((f) => f.checkId === "plugin.placeholder-text.title");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.affectedUrls).toEqual([`${server.url}/about`]);
    expect(mine[0]!.evidence).toEqual({ text: ["Lorem ipsum"] });
  });

  it("reports decisions and health to plugin_status, and the report follows health changes", async () => {
    const dir = await mkdtemp(join(base, "dir-"));
    await cp(EXAMPLE, join(dir, "placeholder-text"), { recursive: true });
    await mkdir(join(dir, "broken"));
    await loadWithPolicy(dir, { policy: parsePolicy({ allowUnsigned: true, allowWeakNetworkIsolation: !isolationSupport().nativeNetworkDenial }) });
    const h = await freshDb();
    try {
      const rep = startPluginStatusReporting(h.db, "test-proc", "cli");
      await rep.flush();
      const rows = await repo.listPluginStatus(h.db);
      expect(rows.map((r) => [r.name, r.mode])).toEqual([["broken", "refused"], ["placeholder-text", "isolated"]]);
      expect(rows[1]).toMatchObject({ processId: "test-proc", processKind: "cli", version: "1.0.0", health: { runs: 0, disabled: false } });
      expect(rows[1]!.detail).toMatchObject({ folder: "placeholder-text", capabilities: { granted: ["crawl.read", "findings.emit"] }, integrity: { status: "unsigned" } });
      expect(rows[0]!.decision).toMatch(/^refused: /);
      await runAuditAsync(result);
      const until = Date.now() + 10_000;
      while (((await repo.listPluginStatus(h.db))[1]!.health as { runs: number }).runs !== 1) {
        if (Date.now() > until) throw new Error("health change was not reported");
        await new Promise((r) => setTimeout(r, 100));
      }
      await rep.stop(true);
      expect(await repo.listPluginStatus(h.db)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("an administrator's re-enable request reaches the process that disabled the plugin, once", async () => {
    const dir = await pluginDir({ flaky: {
      "sitesense-plugin.json": JSON.stringify({ name: "flaky", version: "1.0.0", apiVersion: 1, entry: "plugin.mjs", capabilities: ["crawl.read", "findings.emit"] }),
      "plugin.mjs": "export default { name: 'flaky', version: '1.0.0', apiVersion: 1, setup(api) { api.registerCheck({ id: 'x', category: 'content', title: 'x', run() { process.exit(3); } }); } };",
    } });
    const h = await freshDb();
    try {
      // A request made before this process started is not applied to it.
      await repo.requestPluginEnable(h.db, "flaky", "earlier-admin");
      await loadWithPolicy(dir, { policy: parsePolicy({ allowUnsigned: true, allowWeakNetworkIsolation: !isolationSupport().nativeNetworkDenial, maxConsecutiveFailures: 1 }) });
      const health = () => listLoadedPlugins().find((p) => p.name === "flaky")!.health!;
      const rep = startPluginStatusReporting(h.db, "test-proc", "worker", undefined, { pollMs: 100 });
      await rep.flush();
      await runAuditAsync(result);
      expect(health()).toMatchObject({ disabled: true, failures: 1 });
      const waitUntil = async (what: string, fn: () => boolean | Promise<boolean>) => {
        const until = Date.now() + 10_000;
        while (!(await fn())) { if (Date.now() > until) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 50)); }
      };
      await new Promise((r) => setTimeout(r, 400));
      expect(health().disabled).toBe(true);
      await waitUntil("disabled reported", async () => ((await repo.listPluginStatus(h.db))[0]?.health as { disabled?: boolean } | null)?.disabled === true);

      await repo.requestPluginEnable(h.db, "flaky", "admin");
      await waitUntil("re-enabled by the request", () => !health().disabled);
      await waitUntil("enabled reported", async () => ((await repo.listPluginStatus(h.db))[0]?.health as { disabled?: boolean } | null)?.disabled === false);
      // It fails again and stays disabled: the same request is not applied twice.
      await runAuditAsync(result);
      expect(health()).toMatchObject({ disabled: true, failures: 2 });
      await new Promise((r) => setTimeout(r, 500));
      expect(health().disabled).toBe(true);
      await rep.stop(true);
    } finally {
      await h.close();
    }
  });

  it("is refused under the default policy because it is not signed", async () => {
    const dir = await mkdtemp(join(base, "dir-"));
    await cp(EXAMPLE, join(dir, "placeholder-text"), { recursive: true });
    const [p] = await loadWithPolicy(dir, { policy: parsePolicy({}) });
    expect(p).toMatchObject({ mode: "refused", integrity: { status: "unsigned" } });
    expect(p!.error).toMatch(/not signed/);
  });

  it("states the trust model plainly", () => {
    expect(PLUGIN_TRUST_WARNING).toMatch(/full privileges/);
    expect(PLUGIN_TRUST_WARNING).toMatch(/no sandbox/i);
  });
});

describe("loading", () => {
  it("reports each broken plugin and still loads the good ones", async () => {
    const good = `export default { name: "good", version: "2.0.0", setup(api) {
      api.registerCheck({ id: "always", category: "metadata", title: "Always", run: (c) => [{ severity: "info", title: "Seen", affectedUrls: [c.pages[0].url] }] });
      api.registerAdapter({ kind: "plugin-good", label: "Good adapter", location: "folder", open: async () => { throw new Error("not used"); } });
      api.registerProvider({ kind: "planned", id: "plugin-good-provider", name: "Good provider", category: "analytics", requirement: "Nothing" });
    } };`;
    const dir = await pluginDir({
      good: { "plugin.mjs": good },
      throws: { "plugin.mjs": `export default { name: "throws", version: "1", setup(api) { api.registerCheck({ id: "half", category: "content", title: "x", run: () => [] }); throw new Error("boom"); } };` },
      "not-a-plugin": { "index.mjs": "export const x = 1;" },
      "bad-name": { "plugin.mjs": `export default { name: "Bad Name!", version: "1", setup() {} };` },
      future: { "plugin.mjs": `export default { name: "future", version: "1", apiVersion: 99, setup() {} };` },
      empty: { "README.md": "nothing" },
      syntax: { "plugin.mjs": "export default {{{" },
      escape: { "package.json": JSON.stringify({ main: "../good/plugin.mjs" }) },
    });
    const out = await loadPlugins(dir);
    const by = Object.fromEntries(out.map((p) => [p.path.split(/[\\/]/).pop(), p]));
    expect(by.good).toMatchObject({ error: null, checks: ["plugin.good.always"], adapters: ["plugin-good"], providers: ["plugin-good-provider"] });
    expect(by.throws!.error).toMatch(/setup failed: boom/);
    expect(by["not-a-plugin"]!.error).toMatch(/not a plugin/);
    expect(by["bad-name"]!.error).toMatch(/name/);
    expect(by.future!.error).toMatch(/Needs plugin API 99/);
    expect(by.empty!.error).toMatch(/No plugin/);
    expect(by.syntax!.error).toMatch(/could not be loaded/);
    expect(by.escape!.error).toMatch(/No plugin/);
    // The failed plugin's partial registration was undone; the good one's registrations are live.
    expect(listAuditChecks().map((c) => c.id)).toEqual(["plugin.good.always"]);
    expect(getAdapterFactory("plugin-good")?.label).toBe("Good adapter");
    expect(getProvider("plugin-good-provider")?.name).toBe("Good provider");
    expect(listLoadedPlugins().filter((p) => !p.error).map((p) => p.name)).toEqual(["good"]);
    unloadPlugins();
    expect(getAdapterFactory("plugin-good")).toBeUndefined();
    expect(getProvider("plugin-good-provider")).toBeUndefined();
  });

  it("refuses a plugin that would replace a built-in adapter or provider", async () => {
    const dir = await pluginDir({
      shadow: { "plugin.mjs": `export default { name: "shadow", version: "1", setup(api) { api.registerAdapter({ kind: "static", label: "Fake static", location: "folder", open: async () => null }); } };` },
      shadow2: { "plugin.mjs": `export default { name: "shadow2", version: "1", setup(api) { api.registerProvider({ kind: "planned", id: "wordpress", name: "Fake", category: "cms", requirement: "" }); } };` },
    });
    const out = await loadPlugins(dir);
    expect(out.every((p) => /already registered/.test(p.error ?? ""))).toBe(true);
    expect(getAdapterFactory("static")?.label).not.toBe("Fake static");
  });

  it("a missing plugin folder loads nothing", async () => {
    expect(await loadPlugins(join(base, "does-not-exist"))).toEqual([]);
  });
});

describe("audit checks", () => {
  it("a failing or malformed check is skipped and recorded; the built-in audit still runs", () => {
    const builtIn = runAudit(result).length;
    const off = [
      registerAuditCheck({ id: "plugin.t.throws", category: "content", title: "Throws", run: () => { throw new Error("check broke"); } }),
      registerAuditCheck({ id: "plugin.t.malformed", category: "content", title: "Bad", run: () => [{ severity: "urgent" as "high", title: "x", affectedUrls: [] }] }),
    ];
    expect(runAudit(result).length).toBe(builtIn);
    const errs = Object.fromEntries(listAuditChecks().map((c) => [c.id, c.lastError]));
    expect(errs["plugin.t.throws"]).toBe("check broke");
    expect(errs["plugin.t.malformed"]).toMatch(/malformed/);
    for (const o of off) o();
  });

  it("check ids are namespaced and cannot impersonate built-in checks", () => {
    expect(() => registerAuditCheck({ id: "meta.title-missing", category: "metadata", title: "x", run: () => [] })).toThrow(/plugin\.<plugin>\.<check>/);
    expect(() => registerAuditCheck({ id: "plugin.a.b", category: "nonsense" as "content", title: "x", run: () => [] })).toThrow(/category/);
    const off = registerAuditCheck({ id: "plugin.a.b", category: "content", title: "x", run: () => [{ severity: "low", title: "t", affectedUrls: ["u"], fingerprint: "custom" }] });
    expect(() => registerAuditCheck({ id: "plugin.a.b", category: "content", title: "x", run: () => [] })).toThrow(/already/);
    expect(runAudit(result).find((f) => f.checkId === "plugin.a.b")!.fingerprint).toBe("plugin.a.b:custom");
    off();
  });
});
