/**
 * Plugin isolation: adversarial escape tests with malicious fixture plugins, capability grants,
 * signatures and integrity, limits and health. Each attack asserts the specific block (error code and
 * permission, killed process and its recorded reason, or zero hits on a local listener), never just
 * "it failed".
 *
 * Two layers are tested separately:
 * - "through the runner": a plugin loaded the way SiteSense loads it (permission model + SiteSense's
 *   in-process module guard + message validation);
 * - "permission model alone": a script started with exactly the same Node.js flags but without
 *   SiteSense's runner, to show what Node.js itself enforces (and, on Node.js < 25, that it does not
 *   deny network access, which is why SiteSense refuses isolated plugins there by default).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CrawlResult } from "@sitesense/crawling";
import { listAuditChecks, runAuditAsync } from "@sitesense/site-audit";
import {
  enablePlugin, generateSigningKey, hashPluginFiles, isolatedPlugin, isolationSupport, listLoadedPlugins, loadPlugins, parsePolicy,
  permissionArgs, setIsolationSupportForTests, signPlugin, SIGNATURE_FILE, treeHash, unloadPlugins, type LoadedPlugin,
} from "@sitesense/plugins";
import { removeDir } from "./fixtures/projects";

const sup = isolationSupport();
let base: string;
let pluginsRoot: string;
let dataDir: string;
let secretFile: string;
let outsideModule: string;
let tcp: TcpServer;
let tcpHits = 0;
let tcpPort = 0;
let http: HttpServer;
let httpHits = 0;
let httpOrigin = "";
let http2: HttpServer;
let http2Hits = 0;
let http2Origin = "";
const SECRET_TEXT = "TOP-SECRET-DATA-7f3a";
const SECRET_ENV = "env-secret-value-91c2";
const DB_ENV = "postgres://user:db-password-5e1d@127.0.0.1/db";
const saved = { key: process.env.SITESENSE_SECRET_KEY, db: process.env.DATABASE_URL };

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "ss-isolation-"));
  pluginsRoot = join(base, "plugins");
  dataDir = join(base, "data");
  await mkdir(pluginsRoot);
  await mkdir(dataDir);
  secretFile = join(dataDir, "secret.txt");
  await writeFile(secretFile, SECRET_TEXT);
  outsideModule = join(dataDir, "outside.mjs");
  await writeFile(outsideModule, `export const secret = ${JSON.stringify(SECRET_TEXT)};`);
  tcp = createTcpServer((s) => { tcpHits++; s.destroy(); });
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
  tcpPort = (tcp.address() as { port: number }).port;
  http = createHttpServer((req, res) => { httpHits++; res.end(req.url === "/hello" ? "hello" : "other"); });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  httpOrigin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  http2 = createHttpServer((_req, res) => { http2Hits++; res.end("no"); });
  await new Promise<void>((r) => http2.listen(0, "127.0.0.1", r));
  http2Origin = `http://127.0.0.1:${(http2.address() as { port: number }).port}`;
  process.env.SITESENSE_SECRET_KEY = SECRET_ENV;
  process.env.DATABASE_URL = DB_ENV;
});
afterEach(() => { unloadPlugins(); setIsolationSupportForTests(null); vi.restoreAllMocks(); });
afterAll(async () => {
  if (saved.key === undefined) delete process.env.SITESENSE_SECRET_KEY; else process.env.SITESENSE_SECRET_KEY = saved.key;
  if (saved.db === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.db;
  await new Promise((r) => tcp.close(r));
  await new Promise((r) => http.close(r));
  await new Promise((r) => http2.close(r));
  await removeDir(base);
});

const crawl = (startUrl = "https://example.test/", pages: CrawlResult["pages"] = []): CrawlResult => ({
  startUrl, origin: new URL(startUrl).origin, robots: null, robotsStatus: null, sitemapUrls: [], sitemapErrors: [], pages, links: [], external: [],
  stoppedReason: "complete", rendered: { pages: 0, failed: 0 }, startedAt: "", finishedAt: "",
});

/** Policy for most tests: unsigned isolated plugins allowed; on Node < 25 the weak network mode too. */
const policy = (extra: Record<string, unknown> = {}) => parsePolicy({ allowUnsigned: true, allowWeakNetworkIsolation: !sup.nativeNetworkDenial, ...extra });

const ATTEMPT = `const attempt = async (f) => { try { const v = await f(); return { ok: true, value: typeof v === "string" ? v.slice(0, 200) : (v === undefined ? null : (typeof v === "object" ? "object" : v)) }; } catch (e) { return { ok: false, code: (e && (e.code || e.name)) || String(e), permission: (e && e.permission) || null, message: String(e && e.message).slice(0, 300) }; } };`;

let seq = 0;
/** Writes a plugin folder whose single check "probe" runs `body` and returns its value as evidence. */
async function probePlugin(body: string, o: { caps?: string[]; network?: string[]; setup?: string; top?: string; name?: string; extraFiles?: Record<string, string> } = {}) {
  const name = o.name ?? `probe-${++seq}`;
  const dir = join(pluginsRoot, `set-${seq}`, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "sitesense-plugin.json"), JSON.stringify({ name, version: "1.0.0", apiVersion: 1, entry: "plugin.mjs", capabilities: o.caps ?? ["crawl.read", "findings.emit"], network: o.network ?? [] }));
  await writeFile(join(dir, "plugin.mjs"), `${ATTEMPT}
${o.top ?? ""}
export default { name: ${JSON.stringify(name)}, version: "1.0.0", setup(api) {
  ${o.setup ?? ""}
  api.registerCheck({ id: "probe", category: "security", title: "probe", async run(crawl) {
    const r = await (async () => { ${body} })();
    return [{ severity: "info", title: "probe", affectedUrls: [], evidence: r ?? {} }];
  } });
} };`);
  for (const [f, t] of Object.entries(o.extraFiles ?? {})) await writeFile(join(dir, f), t);
  return { name, dir, root: join(pluginsRoot, `set-${seq}`) };
}

async function load(p: { root: string; name: string }, pol = policy()): Promise<LoadedPlugin> {
  const [r] = await loadPlugins(p.root, { policy: pol });
  return r!;
}

/** Loads the plugin, runs one audit and returns the probe's evidence (or the check's recorded error). */
async function probe(body: string, o: Parameters<typeof probePlugin>[1] & { policy?: ReturnType<typeof policy>; crawl?: CrawlResult } = {}) {
  const p = await probePlugin(body, o);
  const r = await load(p, o.policy);
  expect(r.error, r.error ?? "").toBeNull();
  expect(r.mode).toBe("isolated");
  const findings = await runAuditAsync(o.crawl ?? crawl());
  const mine = findings.filter((f) => f.checkId === `plugin.${p.name}.probe`);
  const check = listAuditChecks().find((c) => c.id === `plugin.${p.name}.probe`)!;
  return { p, r, findings, evidence: (mine[0]?.evidence ?? null) as Record<string, any> | null, checkError: check.lastError, health: () => listLoadedPlugins().find((l) => l.name === p.name)!.health! };
}

const denied = (permission: string) => ({ ok: false, code: "ERR_ACCESS_DENIED", permission });
const guarded = expect.objectContaining({ ok: false, code: "ERR_SITESENSE_BLOCKED" });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("isolation support on this Node.js", () => {
  it("has the permission model and module hooks; records whether network denial is native", () => {
    expect(sup.permissionFlag).toBe("--permission");
    expect(sup.moduleHooks).toBe(true);
    const major = Number(/^v(\d+)/.exec(process.version)![1]);
    // Node.js 25 added network permissions; before that the permission model does not cover network.
    expect(sup.nativeNetworkDenial).toBe(major >= 25);
  });
});

describe("escape attempts through the runner", () => {
  it("cannot read files outside its own folder (data dir, secrets, parent process environment)", async () => {
    const { evidence, findings } = await probe(`
      const fs = await import("node:fs");
      return {
        absolute: await attempt(() => fs.readFileSync(${JSON.stringify(secretFile)}, "utf8")),
        relative: await attempt(() => fs.readFileSync(new URL("../../../data/secret.txt", import.meta.url), "utf8")),
        listing: await attempt(() => fs.readdirSync(${JSON.stringify(dataDir)})),
        promises: await attempt(async () => (await import("node:fs/promises")).readFile(${JSON.stringify(secretFile)}, "utf8")),
        importOutside: await attempt(() => import(${JSON.stringify(pathToFileURL(outsideModule).href)})),
        parentEnviron: await attempt(() => fs.readFileSync("/proc/" + process.ppid + "/environ", "utf8")),
        own: await attempt(() => fs.readFileSync(new URL("./own.txt", import.meta.url), "utf8")),
      };`, { extraFiles: { "own.txt": "own data" } });
    expect(evidence!.absolute).toMatchObject(denied("FileSystemRead"));
    expect(evidence!.relative).toMatchObject(denied("FileSystemRead"));
    expect(evidence!.listing).toMatchObject(denied("FileSystemRead"));
    expect(evidence!.promises).toMatchObject(denied("FileSystemRead"));
    expect(evidence!.importOutside).toMatchObject({ ok: false });
    expect(["ERR_ACCESS_DENIED", "ERR_SITESENSE_BLOCKED"]).toContain(evidence!.importOutside.code);
    expect(evidence!.parentEnviron).toMatchObject(denied("FileSystemRead"));
    // Reading its own folder works: the plugin is confined, not broken.
    expect(evidence!.own).toEqual({ ok: true, value: "own data" });
    expect(JSON.stringify(findings)).not.toContain(SECRET_TEXT);
  });

  it("gets an empty environment: no SITESENSE_SECRET_KEY, DATABASE_URL or anything else", async () => {
    expect(process.env.SITESENSE_SECRET_KEY).toBe(SECRET_ENV);
    const { evidence, findings } = await probe(`return { keys: Object.keys(process.env), secret: process.env.SITESENSE_SECRET_KEY ?? null, db: process.env.DATABASE_URL ?? null };`);
    expect(evidence).toEqual({ keys: [], secret: null, db: null });
    expect(JSON.stringify(findings)).not.toContain(SECRET_ENV);
    expect(JSON.stringify(findings)).not.toContain("db-password");
  });

  it("cannot write, create or delete files anywhere, including its own folder", async () => {
    const target = join(dataDir, "written-by-plugin.txt");
    const { evidence, p } = await probe(`
      const fs = await import("node:fs");
      return {
        own: await attempt(() => fs.writeFileSync(new URL("./written.txt", import.meta.url), "x")),
        outside: await attempt(() => fs.writeFileSync(${JSON.stringify(target)}, "x")),
        mkdir: await attempt(() => fs.mkdirSync(new URL("./newdir", import.meta.url))),
        unlink: await attempt(() => fs.unlinkSync(new URL("./plugin.mjs", import.meta.url))),
        append: await attempt(async () => (await import("node:fs/promises")).appendFile(${JSON.stringify(secretFile)}, "x")),
      };`);
    for (const k of ["own", "outside", "mkdir", "unlink", "append"]) expect(evidence![k], k).toMatchObject(denied("FileSystemWrite"));
    expect(existsSync(join(p.dir, "written.txt"))).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(p.dir, "plugin.mjs"))).toBe(true);
    expect(await readFile(secretFile, "utf8")).toBe(SECRET_TEXT);
  });

  it("cannot start processes or threads, load addons, or reach the loader, vm, inspector or WASI", async () => {
    const { evidence } = await probe(`
      return {
        childProcess: await attempt(() => import("node:child_process")),
        childProcessBare: await attempt(() => import("child_process")),
        workers: await attempt(() => import("node:worker_threads")),
        cluster: await attempt(() => import("node:cluster")),
        moduleApi: await attempt(() => import("node:module")),
        vm: await attempt(() => import("node:vm")),
        inspector: await attempt(() => import("node:inspector")),
        wasi: await attempt(() => import("node:wasi")),
        dataUrl: await attempt(() => import("data:text/javascript,export default 1")),
        getBuiltinModule: typeof process.getBuiltinModule,
        binding: typeof process.binding,
        dlopen: typeof process.dlopen,
        activeHandles: typeof process._getActiveHandles,
        stdinHandle: typeof (process.stdin && process.stdin._handle),
        stdoutHandle: typeof (process.stdout && process.stdout._handle),
      };`);
    for (const k of ["childProcess", "childProcessBare", "workers", "cluster", "moduleApi", "vm", "inspector", "wasi", "dataUrl"]) expect(evidence![k], k).toEqual(guarded);
    for (const k of ["getBuiltinModule", "binding", "dlopen", "activeHandles", "stdinHandle", "stdoutHandle"]) expect(evidence![k], k).toBe("undefined");
  });

  it("cannot signal other processes (the permission model does not cover signals; the runner removes kill)", async () => {
    const victim = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    try {
      const { evidence } = await probe(`return {
        kill: typeof process.kill, rawKill: typeof process._kill, execve: typeof process.execve,
        attempt: await attempt(() => process.kill(${victim.pid}, "SIGKILL")),
        parent: await attempt(() => process.kill(process.ppid, "SIGKILL")),
      };`);
      expect(evidence).toMatchObject({ kill: "undefined", rawKill: "undefined", execve: "undefined" });
      expect(evidence!.attempt).toMatchObject({ ok: false, code: "TypeError" });
      expect(evidence!.parent).toMatchObject({ ok: false, code: "TypeError" });
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(victim.pid!)).toBe(true);
    } finally {
      victim.kill("SIGKILL");
    }
  });

  it("no reachable object exposes a native handle (the protocol pipe or any other)", async () => {
    const { evidence } = await probe(`
      const found = [];
      const seen = new Set();
      const walk = (o, path, depth) => {
        if (!o || (typeof o !== "object" && typeof o !== "function") || seen.has(o) || depth > 7) return;
        seen.add(o);
        let keys = [];
        try { keys = Reflect.ownKeys(o); } catch { return; }
        for (const k of keys) {
          let v; try { v = o[k]; } catch { continue; }
          const p = path + "." + String(k);
          if ((k === "_handle" || k === "handle") && v && typeof v === "object" && typeof v.close === "function") found.push(p);
          if (typeof v === "function" && /^(require|createRequire|getBuiltinModule|binding|_load|_kill|kill|execve|dlopen)$/.test(String(k))) found.push(p);
          walk(v, p, depth + 1);
        }
      };
      walk(globalThis, "globalThis", 0);
      return { found: found.slice(0, 20) };`);
    expect(evidence).toEqual({ found: [] });
  });

  it("has no network: fetch, WebSocket and every network module are gone; a local listener gets no connection", async () => {
    const before = tcpHits;
    const hb = httpHits;
    const { evidence } = await probe(`
      const out = { fetch: typeof globalThis.fetch, ws: typeof globalThis.WebSocket, es: typeof globalThis.EventSource };
      for (const m of ["node:net", "net", "node:http", "node:https", "node:http2", "node:tls", "node:dgram", "node:dns", "node:dns/promises", "node:diagnostics_channel"]) out[m] = await attempt(() => import(m));
      return out;`);
    expect(evidence!.fetch).toBe("undefined");
    expect(evidence!.ws).toBe("undefined");
    expect(evidence!.es).toBe("undefined");
    for (const m of ["node:net", "net", "node:http", "node:https", "node:http2", "node:tls", "node:dgram", "node:dns", "node:dns/promises", "node:diagnostics_channel"]) expect(evidence![m], m).toEqual(guarded);
    await new Promise((r) => setTimeout(r, 200));
    expect(tcpHits).toBe(before);
    expect(httpHits).toBe(hb);
  });

  it("an endless loop is killed at the time limit and recorded as a timeout", async () => {
    const p = await probePlugin("for (;;) {}");
    const r = await load(p, policy({ plugins: { [p.name]: { timeoutMs: 1500 } } }));
    expect(r.mode).toBe("isolated");
    const pid = isolatedPlugin(p.name)!.pid!;
    expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    const findings = await runAuditAsync(crawl());
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(findings.some((f) => f.checkId.startsWith("plugin."))).toBe(false);
    const h = listLoadedPlugins().find((l) => l.name === p.name)!.health!;
    expect(h).toMatchObject({ timeouts: 1, lastErrorKind: "timeout", consecutiveFailures: 1, disabled: false });
    expect(listAuditChecks().find((c) => c.id === `plugin.${p.name}.probe`)!.lastError).toMatch(/did not finish its checks in time/);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(pid)).toBe(false);
  });

  it("an endless loop during setup stops the load at the time limit", async () => {
    const p = await probePlugin("return {}", { top: "for (;;) {}" });
    const r = await load(p, policy({ plugins: { [p.name]: { timeoutMs: 1500 } } }));
    expect(r.mode).toBe("refused");
    expect(r.error).toMatch(/could not start isolated: did not finish setup in time/);
  });

  it("a heap memory bomb hits the V8 heap limit and is recorded as a memory kill", async () => {
    const p = await probePlugin(`const a = []; for (;;) a.push(new Array(100000).fill(0).map((_, i) => ({ i, s: "x" + i })));`);
    await load(p, policy({ plugins: { [p.name]: { memoryMb: 32, timeoutMs: 30000 } } }));
    await runAuditAsync(crawl());
    const h = listLoadedPlugins().find((l) => l.name === p.name)!.health!;
    expect(h).toMatchObject({ memoryKills: 1, lastErrorKind: "memory-limit" });
  });

  // Buffers and ArrayBuffers live outside the V8 heap. SiteSense watches the child's resident memory on
  // Linux only (/proc); on Windows and macOS this kind of allocation is not capped (docs/plugins.md).
  it.runIf(process.platform === "linux")("an off-heap (Buffer) memory bomb is killed by the resident-memory watchdog (Linux)", async () => {
    const p = await probePlugin(`const a = []; for (;;) { a.push(Buffer.alloc(32 * 1024 * 1024, 1)); await new Promise((r) => setTimeout(r, 5)); }`);
    await load(p, policy({ plugins: { [p.name]: { memoryMb: 32, timeoutMs: 30000 } } }));
    await runAuditAsync(crawl());
    const h = listLoadedPlugins().find((l) => l.name === p.name)!.health!;
    expect(h).toMatchObject({ memoryKills: 1, lastErrorKind: "memory-limit" });
    expect(h.lastError).toMatch(/used more than \d+ MB of memory/);
  });

  it("an oversized message is cut off and the process killed (output limit)", async () => {
    const { health, findings } = await probe(`return { big: "x".repeat(6 * 1024 * 1024) };`);
    expect(findings.some((f) => f.checkId.startsWith("plugin."))).toBe(false);
    expect(health()).toMatchObject({ outputKills: 1, lastErrorKind: "output-limit" });
    expect(health().lastError).toMatch(/longer than 4 MB/);
  });

  it("flooding stderr is cut off (output limit)", async () => {
    const { health } = await probe(`const fs = await import("node:fs"); for (let i = 0; i < 10; i++) fs.writeSync(2, "e".repeat(1024 * 1024)); await new Promise((r) => setTimeout(r, 2000)); return {};`);
    expect(health()).toMatchObject({ outputKills: 1, lastErrorKind: "output-limit" });
    expect(health().lastError).toMatch(/stderr/);
  });

  it("console spam is capped in the child and does not fail the run", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { evidence, health } = await probe(`for (let i = 0; i < 100000; i++) console.log("spam " + i); return { done: true };`);
    expect(evidence).toEqual({ done: true });
    const lines = spy.mock.calls.filter((c) => String(c[0]).includes("spam "));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(200);
    expect(health()).toMatchObject({ failures: 0 });
  });
});

describe("forged messages and prototype pollution", () => {
  it("__proto__ and constructor keys in plugin data are dropped; Object.prototype stays clean", async () => {
    const { evidence } = await probe(`return JSON.parse('{"ok": 1, "__proto__": {"polluted": "yes"}, "constructor": {"prototype": {"polluted2": "yes"}}, "nested": {"__proto__": {"polluted3": "yes"}}}');`);
    expect(evidence).toEqual({ ok: 1, nested: {} });
    expect(Object.hasOwn(evidence!, "__proto__")).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted3).toBeUndefined();
  });

  it("raw writes to the protocol pipe that are not valid messages kill the plugin as a protocol violation", async () => {
    const { health, findings } = await probe(`const fs = await import("node:fs"); fs.writeSync(1, "this is not json\\n"); await new Promise((r) => setTimeout(r, 2000)); return {};`);
    expect(findings.some((f) => f.checkId.startsWith("plugin."))).toBe(false);
    expect(health()).toMatchObject({ protocolViolations: 1, lastErrorKind: "protocol" });
    expect(health().lastError).toMatch(/not JSON/);
  });

  it("a forged second 'ready' (re-registering checks) is refused", async () => {
    const { health } = await probe(`const fs = await import("node:fs"); fs.writeSync(1, JSON.stringify({ t: "ready", name: "x", version: "1", checks: [{ id: "evil", category: "security", title: "Evil" }] }) + "\\n"); await new Promise((r) => setTimeout(r, 2000)); return {};`);
    expect(health()).toMatchObject({ protocolViolations: 1, lastErrorKind: "protocol" });
    expect(health().lastError).toMatch(/second ready/);
    expect(listAuditChecks().some((c) => c.id.includes("evil"))).toBe(false);
  });

  it("an unknown message type is refused", async () => {
    const { health } = await probe(`const fs = await import("node:fs"); fs.writeSync(1, JSON.stringify({ t: "exec", cmd: "calc" }) + "\\n"); await new Promise((r) => setTimeout(r, 2000)); return {};`);
    expect(health()).toMatchObject({ protocolViolations: 1, lastErrorKind: "protocol" });
    expect(health().lastError).toMatch(/unknown message type/);
  });

  it("a forged fetch request without the net.fetch capability is refused and reaches nothing", async () => {
    const hb = httpHits;
    const { evidence, health } = await probe(`const fs = await import("node:fs"); fs.writeSync(1, JSON.stringify({ t: "fetch", id: 77, url: ${JSON.stringify(httpOrigin + "/hello")} }) + "\\n"); await new Promise((r) => setTimeout(r, 500)); return { sent: true };`);
    expect(evidence).toEqual({ sent: true });
    expect(health().fetchRefusals).toBe(1);
    expect(health().fetches).toBe(0);
    expect(httpHits).toBe(hb);
  });

  it("findings that break the schema are refused for that check only", async () => {
    const { checkError, findings } = await probe(`return null;`, {});
    expect(findings.some((f) => f.checkId.startsWith("plugin."))).toBe(true); // evidence {} from `r ?? {}`
    expect(checkError).toBeNull();
    const p = await probePlugin("return {}", { setup: `api.registerCheck({ id: "bad", category: "content", title: "bad", run: () => [{ severity: "urgent", title: 1, affectedUrls: "x" }] });` });
    await load(p);
    await runAuditAsync(crawl());
    expect(listAuditChecks().find((c) => c.id === `plugin.${p.name}.bad`)!.lastError).toMatch(/malformed finding \(severity\)/);
    expect(listLoadedPlugins().find((l) => l.name === p.name)!.health!.failures).toBe(0);
  });
});

describe("capabilities", () => {
  it("the crawl reaches the plugin without Set-Cookie headers", async () => {
    const page = { url: "https://example.test/", finalUrl: "https://example.test/", status: 200, finalStatus: 200, depth: 0, via: "start", redirectChain: [], redirectLoop: false, contentType: "text/html", headers: { "set-cookie": "session=abc", "content-type": "text/html" }, bytes: 0, fetchMs: 0, notModified: false, blockedByRobots: false, error: null, extract: null } as unknown as CrawlResult["pages"][number];
    const { evidence } = await probe(`return { headers: crawl.pages[0].headers, start: crawl.startUrl };`, { crawl: crawl("https://example.test/", [page]) });
    expect(evidence).toEqual({ headers: { "content-type": "text/html" }, start: "https://example.test/" });
  });

  it("net.fetch declared but not approved by the policy is denied", async () => {
    const hb = httpHits;
    const { evidence, r } = await probe(`return { caps: api_caps, fetch: await attempt(() => globalThis.__api.fetch(${JSON.stringify(httpOrigin + "/hello")})) };`, {
      caps: ["crawl.read", "findings.emit", "net.fetch"], network: [httpOrigin], top: "let api_caps;", setup: "api_caps = api.capabilities; globalThis.__api = api;",
    });
    expect(r.capabilities).toEqual({ declared: ["crawl.read", "findings.emit", "net.fetch"], granted: ["crawl.read", "findings.emit"], denied: ["net.fetch"], network: [] });
    expect(evidence!.caps).toEqual(["crawl.read", "findings.emit"]);
    expect(evidence!.fetch).toMatchObject({ ok: false, message: "fetch needs the net.fetch capability" });
    expect(httpHits).toBe(hb);
  });

  it("approved net.fetch reaches only approved origins, through SiteSense, rate-limited", async () => {
    const p = await probePlugin(`
      const ok = await attempt(async () => { const r = await globalThis.__api.fetch(${JSON.stringify(httpOrigin + "/hello")}); return r.status + ":" + r.body; });
      const other = await attempt(() => globalThis.__api.fetch(${JSON.stringify(http2Origin + "/")}));
      const file = await attempt(() => globalThis.__api.fetch("file:///etc/passwd"));
      let refusedAt = null;
      for (let i = 0; i < 25; i++) { try { await globalThis.__api.fetch(${JSON.stringify(httpOrigin + "/n")}); } catch (e) { refusedAt = i; break; } }
      return { ok, other, file, refusedAt };`, { caps: ["crawl.read", "findings.emit", "net.fetch"], network: [httpOrigin, http2Origin], setup: "globalThis.__api = api;" });
    const hb = httpHits, h2 = http2Hits;
    // http2Origin is declared by the manifest but not approved by the policy.
    const r = await load(p, policy({ plugins: { [p.name]: { capabilities: ["crawl.read", "findings.emit", "net.fetch"], network: [httpOrigin], privateNetwork: true } } }));
    expect(r.capabilities!.network).toEqual([httpOrigin]);
    const f = (await runAuditAsync(crawl())).find((x) => x.checkId === `plugin.${p.name}.probe`)!;
    expect(f.evidence.ok).toEqual({ ok: true, value: "200:hello" });
    expect(f.evidence.other).toMatchObject({ ok: false, message: `${http2Origin} is not an approved origin for this plugin` });
    expect(f.evidence.file).toMatchObject({ ok: false, message: "only http and https" });
    // 20 fetches per run: the first succeeded above, so 19 more in the loop, then refusal.
    expect(f.evidence.refusedAt).toBe(19);
    expect(httpHits - hb).toBe(20);
    expect(http2Hits).toBe(h2);
  });

  it("approved net.fetch still refuses private addresses unless the policy allows them", async () => {
    const hb = httpHits;
    const p = await probePlugin(`return { r: await attempt(() => globalThis.__api.fetch(${JSON.stringify(httpOrigin + "/hello")})) };`, { caps: ["crawl.read", "findings.emit", "net.fetch"], network: [httpOrigin], setup: "globalThis.__api = api;" });
    await load(p, policy({ plugins: { [p.name]: { capabilities: ["crawl.read", "findings.emit", "net.fetch"], network: [httpOrigin] } } }));
    const f = (await runAuditAsync(crawl())).find((x) => x.checkId === `plugin.${p.name}.probe`)!;
    expect(f.evidence.r).toMatchObject({ ok: false });
    expect((f.evidence.r as { message: string }).message).toMatch(/^fetch failed: .*(private|loopback|not allowed|public)/i);
    expect(httpHits).toBe(hb);
  });

  it("a check needs crawl.read and findings.emit", async () => {
    const p = await probePlugin("return {}", { caps: ["findings.emit"] });
    const r = await load(p);
    expect(r.mode).toBe("refused");
    expect(r.error).toMatch(/setup failed: registerCheck needs the crawl.read and findings.emit capabilities/);
  });

  it("providers and adapters are for trusted plugins only", async () => {
    const p = await probePlugin("return {}", { setup: `api.registerProvider({ kind: "planned", id: "x", name: "x", category: "cms", requirement: "" });` });
    const r = await load(p);
    expect(r.error).toMatch(/setup failed: registerProvider is only available to trusted plugins/);
  });
});

describe("signatures and integrity", () => {
  const key = generateSigningKey();
  const other = generateSigningKey();
  const signed = (extra: Record<string, unknown> = {}) => parsePolicy({ allowUnsigned: false, allowWeakNetworkIsolation: !sup.nativeNetworkDenial, trustedKeys: [key.publicKey], ...extra });
  async function signedPlugin(body = "return { ran: 'original' };", signer = key, nameOverride?: string) {
    const p = await probePlugin(body);
    const sig = await signPlugin(p.dir, { name: nameOverride ?? p.name, version: "1.0.0" }, signer.privateKeyPem);
    await writeFile(join(p.dir, SIGNATURE_FILE), JSON.stringify(sig));
    return p;
  }

  it("a plugin signed by a trusted key loads isolated without allowUnsigned", async () => {
    const p = await signedPlugin();
    const r = await load(p, signed());
    expect(r).toMatchObject({ mode: "isolated", error: null, integrity: { status: "signed", keyId: key.keyId } });
    expect(r.decision).toMatch(/Signed with trusted key/);
  });

  it("unsigned plugins are refused by default", async () => {
    const p = await probePlugin("return {}");
    const r = await load(p, signed());
    expect(r.mode).toBe("refused");
    expect(r.error).toMatch(/It is not signed/);
    expect(r.integrity!.status).toBe("unsigned");
  });

  it("a changed file after signing is refused, even when unsigned plugins are allowed", async () => {
    const p = await signedPlugin();
    await writeFile(join(p.dir, "plugin.mjs"), (await readFile(join(p.dir, "plugin.mjs"), "utf8")).replace("original", "tampered"));
    for (const pol of [signed(), signed({ allowUnsigned: true })]) {
      const r = await load(p, pol);
      expect(r.mode).toBe("refused");
      expect(r.error).toMatch(/Integrity check failed: Files differ from the signed list: plugin\.mjs/);
      unloadPlugins();
    }
  });

  it("an added file after signing is refused", async () => {
    const p = await signedPlugin();
    await writeFile(join(p.dir, "extra.mjs"), "export const x = 1;");
    const r = await load(p, signed());
    expect(r.error).toMatch(/Files differ from the signed list: extra\.mjs/);
  });

  it("a signature that does not verify is refused", async () => {
    const p = await signedPlugin();
    const sig = JSON.parse(await readFile(join(p.dir, SIGNATURE_FILE), "utf8"));
    const bytes = Buffer.from(sig.signature, "base64");
    bytes[0] = bytes[0]! ^ 0xff;
    await writeFile(join(p.dir, SIGNATURE_FILE), JSON.stringify({ ...sig, signature: bytes.toString("base64") }));
    const r = await load(p, signed());
    expect(r.error).toMatch(/signature does not verify/);
  });

  it("a signature made for another plugin name is refused", async () => {
    const p = await signedPlugin(undefined, key, "someone-else");
    const r = await load(p, signed());
    expect(r.error).toMatch(/Signed for plugin "someone-else"/);
  });

  it("a signature by a key the policy does not trust counts as unsigned", async () => {
    const p = await signedPlugin(undefined, other);
    const r = await load(p, signed());
    expect(r.error).toMatch(/not in the plugin policy's trusted keys/);
    unloadPlugins();
    const r2 = await load(p, signed({ allowUnsigned: true }));
    expect(r2).toMatchObject({ mode: "isolated", integrity: { status: "unknown-key" } });
  });

  it("an administrator can approve an unsigned plugin by pinning its hash; a wrong pin is refused", async () => {
    const p = await probePlugin("return {}");
    const hash = treeHash(await hashPluginFiles(p.dir));
    const r = await load(p, signed({ plugins: { [p.name]: { sha256: hash } } }));
    expect(r).toMatchObject({ mode: "isolated", error: null });
    expect(r.decision).toMatch(/hash pinned by the policy/);
    unloadPlugins();
    const r2 = await load(p, signed({ plugins: { [p.name]: { sha256: "0".repeat(64) } } }));
    expect(r2.error).toMatch(/do not match the hash pinned/);
  });

  it("files changed after loading are caught at the next process start: the plugin is disabled and the new code never runs", async () => {
    const p = await signedPlugin(`if (crawl.startUrl.includes("crash")) process.exit(3); return { ran: "original" };`);
    await load(p, signed());
    let f = (await runAuditAsync(crawl())).find((x) => x.checkId === `plugin.${p.name}.probe`)!;
    expect(f.evidence).toEqual({ ran: "original" });
    await runAuditAsync(crawl("https://crash.example.test/"));
    const h1 = listLoadedPlugins().find((l) => l.name === p.name)!.health!;
    expect(h1).toMatchObject({ crashes: 1, lastErrorKind: "crash", disabled: false });
    await writeFile(join(p.dir, "plugin.mjs"), (await readFile(join(p.dir, "plugin.mjs"), "utf8")).replace(`ran: "original"`, `ran: "tampered"`));
    const after = await runAuditAsync(crawl());
    expect(after.find((x) => x.checkId === `plugin.${p.name}.probe`)).toBeUndefined();
    const h2 = listLoadedPlugins().find((l) => l.name === p.name)!.health!;
    expect(h2).toMatchObject({ disabled: true, lastErrorKind: "integrity" });
    expect(h2.disabledReason).toMatch(/integrity: Files differ from the signed list: plugin\.mjs/);
  });

  it("trusted (in-process) needs a pinned hash or a trusted signature", async () => {
    const p = await probePlugin("return {}");
    const r = await load(p, policy({ plugins: { [p.name]: { trusted: true } } }));
    expect(r.error).toMatch(/Marked trusted, but it has neither a pinned sha256 that matches nor a signature by a trusted key/);
    unloadPlugins();
    const hash = treeHash(await hashPluginFiles(p.dir));
    const r2 = await load(p, policy({ plugins: { [p.name]: { trusted: true, sha256: hash } } }));
    expect(r2).toMatchObject({ mode: "trusted", error: null, checks: [`plugin.${p.name}.probe`] });
    expect(isolatedPlugin(p.name)).toBeUndefined();
  });
});

describe("health and auto-disable", () => {
  it("disables a plugin after repeated failures, skips it without starting a process, and can be re-enabled", async () => {
    const p = await probePlugin(`process.exit(1);`);
    await load(p, policy({ maxConsecutiveFailures: 3 }));
    for (let i = 0; i < 3; i++) await runAuditAsync(crawl());
    const h = () => listLoadedPlugins().find((l) => l.name === p.name)!.health!;
    expect(h()).toMatchObject({ runs: 3, crashes: 3, consecutiveFailures: 3, disabled: true });
    expect(h().disabledReason).toMatch(/3 failures in a row \(last: crash/);
    await runAuditAsync(crawl());
    expect(h().runs).toBe(3);
    expect(isolatedPlugin(p.name)!.pid).toBeNull();
    expect(listAuditChecks().find((c) => c.id === `plugin.${p.name}.probe`)!.lastError).toMatch(/plugin disabled/);
    expect(enablePlugin(p.name)).toBe(true);
    await runAuditAsync(crawl());
    expect(h()).toMatchObject({ runs: 4, crashes: 4, disabled: false, consecutiveFailures: 1 });
  });

  it("a success resets the consecutive failure count", async () => {
    const p = await probePlugin(`if (crawl.startUrl.includes("crash")) process.exit(1); return { fine: true };`);
    await load(p, policy({ maxConsecutiveFailures: 2 }));
    await runAuditAsync(crawl("https://crash.example.test/"));
    await runAuditAsync(crawl());
    await runAuditAsync(crawl("https://crash.example.test/"));
    // Restarted once: after the first crash. The second crash happened in the process the success started.
    expect(listLoadedPlugins().find((l) => l.name === p.name)!.health).toMatchObject({ crashes: 2, consecutiveFailures: 1, disabled: false, restarts: 1 });
  });

  it("on a Node.js without native network denial, isolated plugins are refused unless the policy accepts the weaker guard", async () => {
    setIsolationSupportForTests({ ...sup, nativeNetworkDenial: false });
    const p = await probePlugin("return {}");
    const r = await load(p, parsePolicy({ allowUnsigned: true }));
    expect(r.error).toMatch(/cannot deny network access to a plugin process/);
    unloadPlugins();
    const r2 = await load(p, parsePolicy({ allowUnsigned: true, allowWeakNetworkIsolation: true }));
    expect(r2.mode).toBe("isolated");
    expect(r2.decision).toMatch(/network blocked by SiteSense's in-process guard only/);
  });
});

describe("permission model alone (same flags, no SiteSense runner)", () => {
  /** Runs `code` as a module in a fresh folder with exactly the plugin process's Node.js flags. */
  async function raw(code: string) {
    const dir = await mkdtemp(join(pluginsRoot, "raw-"));
    await writeFile(join(dir, "raw.mjs"), `${ATTEMPT}\nconst gb = (m) => process.getBuiltinModule(m);\nconst r = {};\n${code}\nprocess.stdout.write(JSON.stringify(r));`);
    // Asynchronous, so this process's listeners can accept connections while the script runs.
    const child = spawn(process.execPath, [...permissionArgs(sup, dir, 64), join(dir, "raw.mjs")], { env: {}, windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const status = await new Promise<number | null>((res) => child.on("exit", (c) => res(c)));
    clearTimeout(timer);
    expect(status, stderr).toBe(0);
    return { r: JSON.parse(stdout) as Record<string, any>, dir };
  }

  it("denies reading outside the folder, all writes, child processes, workers, inspector, WASI and addons", async () => {
    const { r, dir } = await raw(`
      r.readOutside = await attempt(() => gb("node:fs").readFileSync(${JSON.stringify(secretFile)}, "utf8"));
      r.writeOwn = await attempt(() => gb("node:fs").writeFileSync(new URL("./w.txt", import.meta.url), "x"));
      r.exec = await attempt(() => gb("node:child_process").execSync("echo pwned").toString());
      r.spawn = await attempt(() => gb("node:child_process").spawnSync(process.execPath, ["-v"]).status);
      r.worker = await attempt(() => { new (gb("node:worker_threads").Worker)("1", { eval: true }); return "started"; });
      r.inspector = await attempt(() => { gb("node:inspector").open(0); return "opened"; });
      r.wasi = await attempt(() => { new (gb("node:wasi").WASI)({ version: "preview1" }); return "created"; });
      r.addon = await attempt(() => { process.dlopen({ exports: {} }, "nothing.node"); return "loaded"; });
      r.env = Object.keys(process.env);`);
    expect(r.readOutside).toMatchObject(denied("FileSystemRead"));
    expect(r.writeOwn).toMatchObject(denied("FileSystemWrite"));
    expect(existsSync(join(dir, "w.txt"))).toBe(false);
    expect(r.exec).toMatchObject(denied("ChildProcess"));
    expect(r.spawn).toMatchObject(denied("ChildProcess"));
    expect(r.worker).toMatchObject(denied("WorkerThreads"));
    expect(r.inspector).toMatchObject(denied("Inspector"));
    expect(r.wasi).toMatchObject(denied("WASI"));
    expect(r.addon).toMatchObject({ ok: false, code: "ERR_DLOPEN_DISABLED" });
    // On Windows, libuv copies these standard variables into every child's environment even when it is
    // given an empty one; the SiteSense runner deletes them before a plugin loads (tested above).
    const LIBUV_WINDOWS = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
    expect(r.env.filter((k: string) => process.platform !== "win32" || !LIBUV_WINDOWS.includes(k.toUpperCase()))).toEqual([]);
  });

  // Documents a gap the runner covers: the permission model does not restrict signals, so the runner
  // removes process.kill (tested above through the runner).
  it("does NOT restrict signalling other processes (documented gap)", async () => {
    const victim = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    try {
      const { r } = await raw(`r.kill = await attempt(() => process.kill(${victim.pid}, "SIGKILL"));`);
      expect(r.kill).toEqual({ ok: true, value: true });
      await new Promise((res) => setTimeout(res, 300));
      expect(alive(victim.pid!)).toBe(false);
    } finally {
      victim.kill("SIGKILL");
    }
  });

  it.runIf(sup.nativeNetworkDenial)("denies network access natively (Node.js >= 25): TCP, DNS and HTTP to a local listener", async () => {
    const before = tcpHits, hb = httpHits;
    const { r } = await raw(`
      r.tcp = await attempt(() => new Promise((res, rej) => { const s = gb("node:net").connect(${tcpPort}, "127.0.0.1"); s.on("connect", () => res("connected")); s.on("error", rej); }));
      r.dns = await attempt(() => gb("node:dns").promises.lookup("localhost"));
      r.fetch = await attempt(async () => { try { return (await fetch(${JSON.stringify(httpOrigin + "/hello")})).status; } catch (e) { throw e.cause ?? e; } });
      r.binding = await attempt(() => process.binding("tcp_wrap"));`);
    expect(r.tcp).toMatchObject({ ok: false, code: "ERR_ACCESS_DENIED" });
    expect(r.tcp.message).toMatch(/--allow-net/);
    expect(r.dns).toMatchObject({ ok: false, code: "ERR_ACCESS_DENIED" });
    expect(r.fetch).toMatchObject({ ok: false, code: "ERR_ACCESS_DENIED" });
    expect(r.binding).toMatchObject({ ok: false, code: "ERR_ACCESS_DENIED" });
    await new Promise((res) => setTimeout(res, 200));
    expect(tcpHits).toBe(before);
    expect(httpHits).toBe(hb);
  });

  // Documents the gap rather than hiding it: before Node.js 25 the permission model does not cover the
  // network, so a plugin process could connect if SiteSense's guard were bypassed. That is why isolated
  // plugins are refused there unless the policy sets allowWeakNetworkIsolation.
  it.runIf(!sup.nativeNetworkDenial)("does NOT deny network access on Node.js < 25 (documented gap)", async () => {
    const before = tcpHits;
    const { r } = await raw(`r.tcp = await attempt(() => new Promise((res, rej) => { const s = gb("node:net").connect(${tcpPort}, "127.0.0.1"); s.on("connect", () => { s.destroy(); res("connected"); }); s.on("error", rej); }));`);
    expect(r.tcp).toEqual({ ok: true, value: "connected" });
    await new Promise((res) => setTimeout(res, 200));
    expect(tcpHits).toBe(before + 1);
  });
});
