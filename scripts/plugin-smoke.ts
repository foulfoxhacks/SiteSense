/**
 * Smoke test for isolated plugins in an installed SiteSense (used by CI inside the Docker image, as the
 * image's unprivileged user). Checks, on this Node.js:
 *   - the permission model is available and denies network access by itself (Node.js 25+), so isolated
 *     plugins run without `allowWeakNetworkIsolation`;
 *   - a process started with the isolated-plugin flags cannot connect to a local TCP listener, cannot
 *     read outside its folder and cannot write (the listener counts connections: it must see none);
 *   - the example plugin, unsigned but allowed by the policy, loads isolated and adds its finding to a
 *     real crawl run through AutoPilot `crawl.website` and a worker, on a throwaway in-memory database.
 *
 *   node --import tsx scripts/plugin-smoke.ts [--allow-weak]
 *       --allow-weak: accept a Node.js without native network denial (for local runs on Node.js 22/24)
 *
 * Prints one JSON line with the result, then PASS/FAIL lines; exit code 0 when every check passed.
 */
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as repo from "@sitesense/database";
import { propose, runOnce } from "@sitesense/autopilot";
import { isolationSupport, loadPlugins, parsePolicy, permissionArgs, unloadPlugins } from "@sitesense/plugins";

// Local fixture servers on 127.0.0.1: this harness runs as a development instance (private-network opt-ins allowed).
process.env.SITESENSE_ALLOW_PRIVATE_NETWORK ??= "1";

const allowWeak = process.argv.includes("--allow-weak");
const ROOT = resolve(import.meta.dirname, "..");
const checks: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);
const out: Record<string, unknown> = {};

const sup = isolationSupport();
out.support = sup;
check("permission model available", !!sup.permissionFlag && sup.moduleHooks);
check(allowWeak ? "network denial checked (weak mode accepted)" : "network denied natively by Node.js", allowWeak || sup.nativeNetworkDenial);

const work = await mkdtemp(join(tmpdir(), "ss-plugin-smoke-"));
let tcpHits = 0;
const tcp = createServer((s) => { tcpHits++; s.destroy(); });
await new Promise<void>((ok) => tcp.listen(0, "127.0.0.1", ok));
const tcpPort = (tcp.address() as AddressInfo).port;
const site = createHttpServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/robots.txt") return void res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\nAllow: /\n");
  if (path === "/") return void res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1><a href="/about">About</a></body></html>');
  if (path === "/about") return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><html><head><title>Lorem ipsum</title></head><body><h1>About</h1><p>Text.</p></body></html>");
  res.writeHead(404).end();
});
await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

try {
  // 1. The bare permission model with the isolated-plugin flags (no SiteSense runner in between).
  const own = join(work, "own");
  await cp(join(ROOT, "examples/plugins/placeholder-text"), own, { recursive: true });
  const probe = `
    import net from "node:net"; import fs from "node:fs";
    const r = {};
    r.tcp = await new Promise((done) => { try { const s = net.connect(${tcpPort}, "127.0.0.1"); s.on("connect", () => { s.destroy(); done("connected"); }); s.on("error", (e) => done(e.code)); } catch (e) { done(e.code); } });
    try { fs.readFileSync(${JSON.stringify(join(ROOT, "package.json"))}); r.read = "read"; } catch (e) { r.read = e.code; }
    try { fs.writeFileSync(${JSON.stringify(join(own, "x.txt"))}, "x"); r.write = "written"; } catch (e) { r.write = e.code; }
    try { fs.readFileSync(${JSON.stringify(join(own, "plugin.mjs"))}); r.own = "read"; } catch (e) { r.own = e.code; }
    process.stdout.write(JSON.stringify(r));`;
  const bare = await new Promise<string>((done) => {
    const c = spawn(process.execPath, [...permissionArgs(sup, own, 64), "--input-type=module", "-e", probe], { cwd: own, env: {}, windowsHide: true });
    let s = "";
    c.stdout.on("data", (d) => { s += d; });
    c.on("exit", () => done(s));
  });
  const b = JSON.parse(bare || "{}") as Record<string, string>;
  out.bare = { ...b, tcpHits };
  if (sup.nativeNetworkDenial) check("bare process: TCP connect denied (ERR_ACCESS_DENIED)", b.tcp === "ERR_ACCESS_DENIED");
  check("bare process: no connection reached the listener", sup.nativeNetworkDenial ? tcpHits === 0 : true);
  check("bare process: read outside its folder denied", b.read === "ERR_ACCESS_DENIED");
  check("bare process: write denied", b.write === "ERR_ACCESS_DENIED");
  check("bare process: reads its own folder", b.own === "read");

  // 2. The example plugin, isolated, on a real crawl.
  const dir = join(work, "plugins");
  await cp(join(ROOT, "examples/plugins/placeholder-text"), join(dir, "placeholder-text"), { recursive: true });
  const [p] = await loadPlugins(dir, { policy: parsePolicy({ allowUnsigned: true, allowWeakNetworkIsolation: allowWeak }) });
  out.plugin = { mode: p?.mode, decision: p?.decision, error: p?.error };
  check("example plugin loads isolated", p?.mode === "isolated" && !p.error);

  const h = await repo.openDatabase("memory://");
  try {
    await repo.migrate(h.db);
    const bs = await repo.bootstrap(h.db, { organization: "Smoke", workspace: "Smoke", email: "smoke@example.test", name: "Smoke", password: "smoke test password" });
    const project = await repo.createProject(h.db, bs.workspace.id, "Smoke");
    const w = await repo.createWebsite(h.db, bs.workspace.id, { projectId: project.id, url: `${origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0, crawlMaxPages: 10 });
    const action = await propose(h.db, { workspaceId: bs.workspace.id, operation: "crawl.website", input: { websiteId: w.id }, trigger: "user", principal: { kind: "user", id: bs.user.id, role: "owner" } });
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (!(await runOnce(h.db, "plugin-smoke", 60_000))) {
        const a = await repo.getAction(h.db, bs.workspace.id, action.id);
        if (a && ["succeeded", "failed", "cancelled", "unsupported", "rolled_back"].includes(a.status)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const done = (await repo.getAction(h.db, bs.workspace.id, action.id))!;
    check("crawl action succeeded", done.status === "succeeded");
    const crawlId = (done.result as { crawlId?: string } | null)?.crawlId;
    const findings = crawlId ? await repo.listFindings(h.db, bs.workspace.id, crawlId) : [];
    const mine = findings.filter((f) => f.checkId === "plugin.placeholder-text.title");
    out.findings = mine.map((f) => f.affectedUrls);
    check("the isolated plugin's finding was stored", mine.length === 1 && mine[0]!.affectedUrls[0] === `${origin}/about`);
    check("built-in findings stored too", findings.some((f) => !f.checkId.startsWith("plugin.")));
  } finally {
    await h.close();
  }
} finally {
  unloadPlugins();
  tcp.close();
  site.close();
  await rm(work, { recursive: true, force: true });
}

process.stdout.write(JSON.stringify(out) + "\n");
const failed = checks.filter(([, ok]) => !ok);
for (const [name, ok] of checks) process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n`);
process.exit(failed.length ? 1 : 0);
