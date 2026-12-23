/**
 * Source of the child process that runs one untrusted plugin. It is passed to `node -e` (no file to
 * resolve, so it works the same from the web app's bundle, the worker and the CLI) and runs under
 * Node's permission model with read access to the plugin's folder only (see isolated.ts for the flags).
 *
 * The child speaks newline-delimited JSON on stdin/stdout. Before the plugin is imported it:
 * - registers module hooks that refuse network, process, worker, inspector, vm and module-loader
 *   builtins and any module outside the plugin folder (a second layer; on Node >= 25 the permission
 *   model already denies network access natively);
 * - removes fetch, WebSocket, EventSource, process.getBuiltinModule, process.binding and the
 *   active-handle accessors, and replaces process.stdin/stdout/stderr, so the plugin cannot reach the
 *   protocol pipe's handle;
 * - empties process.env (the host already passes an empty environment; on Windows libuv adds a few
 *   standard variables such as USERNAME and TEMP, removed here);
 * - routes console output into capped log messages.
 * Everything the plugin can send is validated by the host: forging protocol messages gives a plugin
 * nothing it could not get by returning values from its own check.
 *
 * Plain JavaScript without template literals, because it lives in a String.raw template.
 */
export const RUNNER_SOURCE = String.raw`
import { registerHooks, isBuiltin } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { sep } from "node:path";

const cfg = JSON.parse(process.argv[process.argv.length - 1]);
const DIR = cfg.dir.endsWith(sep) ? cfg.dir : cfg.dir + sep;
const ALLOWED_BUILTINS = new Set(["assert", "assert/strict", "buffer", "crypto", "events", "fs", "fs/promises", "path", "path/posix", "path/win32", "querystring", "stream", "stream/promises", "stream/web", "string_decoder", "timers", "timers/promises", "url", "util", "util/types", "zlib"]);
const blocked = (what) => { const e = new Error("SiteSense plugin sandbox: " + what + " is not available to isolated plugins"); e.code = "ERR_SITESENSE_BLOCKED"; return e; };

registerHooks({
  resolve(specifier, context, next) {
    const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
    if (specifier.startsWith("node:") || isBuiltin(specifier)) {
      if (!ALLOWED_BUILTINS.has(bare)) throw blocked("module " + specifier);
      return next(specifier, context);
    }
    const r = next(specifier, context);
    if (!r.url.startsWith("file:")) throw blocked("module " + specifier);
    const p = fileURLToPath(r.url);
    if (!(p + sep).startsWith(DIR) && !p.startsWith(DIR)) throw blocked("module outside the plugin folder " + specifier);
    return r;
  },
});

// The protocol streams, captured before the plugin runs; then hidden from it.
const input = process.stdin;
const out = process.stdout;
const rawWrite = out.write.bind(out);
let outBroken = false;
out.on("error", () => { outBroken = true; });
const send = (m) => { if (!outBroken) rawWrite(JSON.stringify(m) + "\n"); };
const logs = { n: 0 };
const log = (text) => { if (logs.n++ < 200) send({ t: "log", message: String(text).slice(0, 2000) }); };
const fakeStream = { write: (s) => { log(s); return true; }, on() { return this; }, once() { return this; }, end() {}, isTTY: false, fd: -1 };
for (const name of ["stdout", "stderr", "stdin"]) Object.defineProperty(process, name, { value: fakeStream, configurable: false, enumerable: true, writable: false });
for (const k of ["log", "info", "warn", "error", "debug", "trace"]) console[k] = (...a) => log(a.map((x) => typeof x === "string" ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })()).join(" "));
for (const k of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) { try { delete globalThis[k]; } catch {} }
// The host passes an empty environment, but on Windows libuv adds a few standard variables (user name,
// profile and temp paths); remove whatever is there.
for (const k of Object.keys(process.env)) delete process.env[k];
// kill/_kill: Node's permission model does not cover signals, so a plugin could otherwise signal any
// process of the same user (the SiteSense server included). execve would replace this process.
for (const k of ["getBuiltinModule", "binding", "_linkedBinding", "dlopen", "_getActiveHandles", "_getActiveRequests", "openStdin", "_debugProcess", "_debugEnd", "_startProfilerIdleNotifier", "kill", "_kill", "execve", "setuid", "setgid", "seteuid", "setegid", "setgroups", "initgroups"]) {
  try { Object.defineProperty(process, k, { value: undefined, configurable: false, writable: false }); } catch {}
}

const grants = new Set(cfg.grants);
const checks = new Map();
let fetchSeq = 0;
const pendingFetch = new Map();
const api = Object.freeze({
  apiVersion: cfg.apiVersion,
  isolated: true,
  capabilities: Object.freeze([...grants]),
  registerCheck(c) {
    if (!grants.has("crawl.read") || !grants.has("findings.emit")) throw new Error("registerCheck needs the crawl.read and findings.emit capabilities");
    if (!c || typeof c.id !== "string" || typeof c.run !== "function") throw new Error("registerCheck needs an id and a run function");
    if (checks.has(c.id)) throw new Error("check " + c.id + " registered twice");
    checks.set(c.id, { id: c.id, category: c.category, title: String(c.title ?? c.id), run: c.run });
  },
  registerProvider() { throw new Error("registerProvider is only available to trusted plugins (see docs/plugins.md)"); },
  registerAdapter() { throw new Error("registerAdapter is only available to trusted plugins (see docs/plugins.md)"); },
  log(m) { log(m); },
  fetch(url) {
    if (!grants.has("net.fetch")) return Promise.reject(new Error("fetch needs the net.fetch capability"));
    const id = ++fetchSeq;
    send({ t: "fetch", id, url: String(url) });
    return new Promise((res, rej) => pendingFetch.set(id, { res, rej }));
  },
});

let buf = "";
input.setEncoding("utf8");
input.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    void handle(m);
  }
});
input.on("end", () => process.exit(0));

async function handle(m) {
  if (m.t === "fetch-result") {
    const p = pendingFetch.get(m.id);
    if (!p) return;
    pendingFetch.delete(m.id);
    if (m.ok) p.res({ status: m.status, headers: m.headers, body: m.body }); else p.rej(new Error(m.error));
    return;
  }
  if (m.t === "run") {
    logs.n = 0;
    const results = {};
    for (const [id, c] of checks) {
      try {
        const r = await c.run(m.crawl);
        results[id] = { ok: true, findings: r };
      } catch (e) {
        results[id] = { ok: false, error: String((e && e.message) || e).slice(0, 1000) };
      }
    }
    send({ t: "result", id: m.id, results });
  }
}

try {
  const mod = await import(pathToFileURL(cfg.entry).href);
  const p = mod && mod.default;
  if (!p || typeof p !== "object" || typeof p.setup !== "function") throw new Error("The module's default export is not a plugin (use definePlugin({ name, version, setup })).");
  await p.setup(api);
  send({ t: "ready", name: String(p.name), version: String(p.version ?? "?"), checks: [...checks.values()].map((c) => ({ id: c.id, category: c.category, title: c.title })) });
} catch (e) {
  send({ t: "fatal", error: String((e && e.message) || e).slice(0, 1000), code: e && e.code ? String(e.code) : null });
  setTimeout(() => process.exit(1), 50);
}
`;
