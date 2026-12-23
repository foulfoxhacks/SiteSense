/**
 * Host side of isolated (untrusted) plugins: one child Node.js process per plugin, started with the
 * permission model so that it can read only its own folder and cannot write files, start processes or
 * worker threads, load native addons, use WASI or the inspector, and (on Node.js >= 25) open network
 * connections. Its environment is empty. It talks to the host only through validated NDJSON messages.
 *
 * Limits: wall-clock timeout per run (the process is killed), V8 heap size, resident memory on Linux,
 * protocol line and total output size, messages per run, and net.fetch calls per run and per minute.
 * Failures are counted per plugin; after `maxConsecutiveFailures` in a row the plugin is disabled.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { safeFetch } from "@sitesense/core";
import type { CrawlResult } from "@sitesense/crawling";
import { RUNNER_SOURCE } from "./runner-source";
import { LIMITS, parseUntrusted, validateFindings, validateMessage, type ChildMessage, type PluginFinding } from "./protocol";
import type { Capability } from "./policy";

export interface IsolationSupport {
  /** The flag that turns on the permission model, or null when this Node.js has none. */
  permissionFlag: "--permission" | "--experimental-permission" | null;
  /** The permission model denies network access by itself (Node.js >= 25). */
  nativeNetworkDenial: boolean;
  /** module.registerHooks exists (Node.js >= 22.15), needed for the module guard. */
  moduleHooks: boolean;
  node: string;
}

/** Plugin processes get no environment variables (typed loosely: Next.js declares NODE_ENV required). */
const EMPTY_ENV = {} as NodeJS.ProcessEnv;

let support: IsolationSupport | null = null;
/**
 * Probes this Node.js once: runs a child with the permission model and checks what it enforces by
 * behaviour, not by version or API answers (Node.js 24 answers process.permission.has("net") with
 * false although it does not restrict the network). Network denial counts only when a DNS lookup of
 * localhost in the child fails with ERR_ACCESS_DENIED.
 */
export function isolationSupport(): IsolationSupport {
  if (support) return support;
  const probe = (flag: string) => spawnSync(process.execPath, [flag, "--input-type=module", "-e",
    "import m from 'node:module'; import dns from 'node:dns'; let net = 'allowed'; " +
    "try { await dns.promises.lookup('localhost'); } catch (e) { net = e && e.code === 'ERR_ACCESS_DENIED' ? 'denied' : 'error'; } " +
    "process.stdout.write(JSON.stringify({ net, hooks: typeof m.registerHooks === 'function' }));"],
    { env: EMPTY_ENV, encoding: "utf8", timeout: 15_000, windowsHide: true });
  for (const flag of ["--permission", "--experimental-permission"] as const) {
    const r = probe(flag);
    if (r.status === 0) {
      try {
        const o = JSON.parse(r.stdout) as { net: string; hooks: boolean };
        return (support = { permissionFlag: flag, nativeNetworkDenial: o.net === "denied", moduleHooks: o.hooks, node: process.version });
      } catch { /* try the next flag */ }
    }
  }
  return (support = { permissionFlag: null, nativeNetworkDenial: false, moduleHooks: false, node: process.version });
}

/** Test hook: pretend this Node.js supports less (for example no native network denial). Null resets. */
export function setIsolationSupportForTests(s: IsolationSupport | null) { support = s; }

/**
 * Node.js flags for a plugin process: the permission model with read access to the plugin folder only
 * and nothing else granted (no --allow-fs-write, --allow-child-process, --allow-worker, --allow-addons,
 * --allow-wasi, --allow-inspector or --allow-net), a V8 heap limit, no __proto__ accessor, no addons.
 */
export function permissionArgs(sup: IsolationSupport, dir: string, memoryMb: number): string[] {
  if (!sup.permissionFlag) throw new Error("This Node.js has no permission model.");
  return [sup.permissionFlag, `--allow-fs-read=${dir}`, `--max-old-space-size=${memoryMb}`, "--disable-proto=delete", "--no-addons"];
}

export type FailureKind = "crash" | "timeout" | "memory-limit" | "output-limit" | "rate-limit" | "protocol" | "start" | "integrity";

export interface PluginHealth {
  runs: number;
  failures: number;
  crashes: number;
  timeouts: number;
  memoryKills: number;
  outputKills: number;
  protocolViolations: number;
  fetches: number;
  fetchRefusals: number;
  consecutiveFailures: number;
  disabled: boolean;
  disabledReason: string | null;
  lastError: string | null;
  lastErrorKind: FailureKind | null;
  lastErrorAt: string | null;
  lastRunMs: number | null;
  restarts: number;
}

export const emptyHealth = (): PluginHealth => ({ runs: 0, failures: 0, crashes: 0, timeouts: 0, memoryKills: 0, outputKills: 0, protocolViolations: 0, fetches: 0, fetchRefusals: 0, consecutiveFailures: 0, disabled: false, disabledReason: null, lastError: null, lastErrorKind: null, lastErrorAt: null, lastRunMs: null, restarts: 0 });

export interface IsolatedOptions {
  name: string;
  dir: string;
  entry: string;
  apiVersion: number;
  grants: Capability[];
  /** Origins net.fetch may reach (already the intersection of manifest and policy). */
  network: string[];
  privateNetwork: boolean;
  timeoutMs: number;
  memoryMb: number;
  maxConsecutiveFailures: number;
  /** Re-checks the plugin's files before every (re)start; returns null when fine, else the reason. */
  verify: () => Promise<string | null>;
  log: (message: string) => void;
  /** Called after every change of health (for persisting and display). */
  onHealth?: (h: PluginHealth) => void;
  /** Test hook: replace the fetch used by net.fetch. */
  fetchImpl?: typeof fetch;
}

export interface Registration { name: string; version: string; checks: Array<{ id: string; category: string; title: string }> }

class PluginFailure extends Error {
  constructor(public kind: FailureKind, message: string) { super(message); }
}

const FETCH_PER_RUN = 20;
const FETCH_PER_MINUTE = 60;
const FETCH_BODY_MAX = 1024 * 1024;
const MESSAGES_PER_RUN = 2000;
const OUTPUT_PER_RUN = 16 * 1024 * 1024;
const STDERR_MAX = 4 * 1024 * 1024;

/** Removes Set-Cookie from headers, which belongs to the crawled site's visitors, not to the plugin. */
function crawlForPlugin(c: CrawlResult): CrawlResult {
  return { ...c, pages: c.pages.map((p) => ({ ...p, headers: Object.fromEntries(Object.entries(p.headers ?? {}).filter(([k]) => k.toLowerCase() !== "set-cookie")) })) };
}

export class IsolatedPlugin {
  readonly health: PluginHealth = emptyHealth();
  private child: ChildProcess | null = null;
  private seq = 0;
  private pending: { id: number; resolve: (m: Extract<ChildMessage, { t: "result" }>) => void; reject: (e: PluginFailure) => void } | null = null;
  private killReason: PluginFailure | null = null;
  private readyWait: { resolve: (r: Registration) => void; reject: (e: PluginFailure) => void } | null = null;
  private stderrTail = "";
  private stderrBytes = 0;
  private runBytes = 0;
  private runMessages = 0;
  private runFetches = 0;
  private fetchTimes: number[] = [];
  private registration: Registration | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastCrawl: { crawl: CrawlResult; promise: Promise<Record<string, PluginFinding[] | Error>> } | null = null;

  constructor(readonly opts: IsolatedOptions) {}

  get registered() { return this.registration; }

  /** Starts the child and returns what the plugin registered. Throws PluginFailure when it cannot start. */
  async start(): Promise<Registration> {
    if (this.health.disabled) throw new PluginFailure("start", `disabled: ${this.health.disabledReason}`);
    const bad = await this.opts.verify();
    if (bad) { this.disable(`integrity: ${bad}`, "integrity"); throw new PluginFailure("integrity", bad); }
    const sup = isolationSupport();
    if (!sup.permissionFlag || !sup.moduleHooks) throw new PluginFailure("start", `This Node.js (${sup.node}) cannot isolate plugins (needs the permission model and module.registerHooks, Node.js 22.15 or later).`);
    const cfg = { dir: this.opts.dir, entry: this.opts.entry, grants: this.opts.grants, apiVersion: this.opts.apiVersion };
    const args = [...permissionArgs(sup, this.opts.dir, this.opts.memoryMb), "--input-type=module", "-e", RUNNER_SOURCE, JSON.stringify(cfg)];
    this.killReason = null;
    this.stderrTail = "";
    this.stderrBytes = 0;
    const child: ChildProcess = spawn(process.execPath, args, { cwd: this.opts.dir, env: EMPTY_ENV, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    let buf = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      this.runBytes += d.length;
      if (this.runBytes > OUTPUT_PER_RUN) return this.kill(new PluginFailure("output-limit", `wrote more than ${OUTPUT_PER_RUN / 1024 / 1024} MB in one run`));
      buf += d;
      if (buf.length > LIMITS.maxLine && !buf.includes("\n")) return this.kill(new PluginFailure("output-limit", `sent a message longer than ${LIMITS.maxLine / 1024 / 1024} MB`));
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.length > LIMITS.maxLine) return this.kill(new PluginFailure("output-limit", `sent a message longer than ${LIMITS.maxLine / 1024 / 1024} MB`));
        this.onLine(line);
        if (this.child !== child) return;
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (d: string) => {
      this.stderrBytes += d.length;
      this.stderrTail = (this.stderrTail + d).slice(-8192);
      if (this.stderrBytes > STDERR_MAX) this.kill(new PluginFailure("output-limit", "wrote more than 4 MB to stderr"));
    });
    child.stdin!.on("error", () => undefined);
    child.on("error", (e: Error) => this.onExit(child, null, null, e));
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => this.onExit(child, code, signal));
    child.unref();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    (child.stderr as unknown as { unref?: () => void }).unref?.();
    (child.stdin as unknown as { unref?: () => void }).unref?.();
    this.startWatchdog(child);
    const startTimeout = Math.min(this.opts.timeoutMs, 15_000);
    try {
      const reg = await this.withTimeout(new Promise<Registration>((resolve, reject) => { this.readyWait = { resolve, reject }; }), startTimeout, "did not finish setup in time");
      this.registration = reg;
      return reg;
    } finally {
      this.readyWait = null;
    }
  }

  private startWatchdog(child: ChildProcess) {
    // Resident memory catches allocations outside the V8 heap (Buffers, ArrayBuffers). Linux only.
    if (process.platform !== "linux" || !child.pid) return;
    const limit = (this.opts.memoryMb * 2 + 64) * 1024; // kB
    const path = `/proc/${child.pid}/status`;
    this.watchdog = setInterval(() => {
      readFile(path, "utf8").then((s) => {
        const kb = Number(/VmRSS:\s+(\d+)/.exec(s)?.[1] ?? 0);
        if (kb > limit && this.child === child) this.kill(new PluginFailure("memory-limit", `used more than ${Math.round(limit / 1024)} MB of memory`));
      }, () => undefined);
    }, 50);
    this.watchdog.unref();
  }

  private withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => { this.kill(new PluginFailure("timeout", `${what} (${ms} ms)`)); }, ms);
      p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  private onLine(line: string) {
    if (++this.runMessages > MESSAGES_PER_RUN) return this.kill(new PluginFailure("rate-limit", `sent more than ${MESSAGES_PER_RUN} messages in one run`));
    let raw: unknown;
    try { raw = parseUntrusted(line); } catch { return this.violation("a line that is not JSON"); }
    const m = validateMessage(raw);
    if ("violation" in m) return this.violation(m.violation);
    switch (m.t) {
      case "log": this.opts.log(m.message); return;
      case "ready":
        if (!this.readyWait) return this.violation("a second ready message");
        this.readyWait.resolve({ name: m.name, version: m.version, checks: m.checks });
        return;
      case "fatal":
        if (this.readyWait) { const w = this.readyWait; this.readyWait = null; w.reject(new PluginFailure("start", `setup failed: ${m.error}`)); }
        return;
      case "fetch": void this.onFetch(m); return;
      case "result":
        if (!this.pending || this.pending.id !== m.id) return this.violation("a result for no pending run");
        this.pending.resolve(m);
        return;
    }
  }

  private violation(what: string) {
    this.health.protocolViolations++;
    this.kill(new PluginFailure("protocol", `protocol violation: ${what}`));
  }

  private async onFetch(m: Extract<ChildMessage, { t: "fetch" }>) {
    const reply = (r: Record<string, unknown>) => { try { this.child?.stdin?.write(JSON.stringify({ t: "fetch-result", id: m.id, ...r }) + "\n"); } catch { /* child gone */ } };
    const refuse = (error: string) => { this.health.fetchRefusals++; this.emitHealth(); reply({ ok: false, error }); };
    if (!this.opts.grants.includes("net.fetch")) return refuse("net.fetch is not granted to this plugin");
    let url: URL;
    try { url = new URL(m.url); } catch { return refuse("not a URL"); }
    if (url.protocol !== "https:" && url.protocol !== "http:") return refuse("only http and https");
    if (url.username || url.password) return refuse("URLs with credentials are refused");
    if (!this.opts.network.includes(url.origin)) return refuse(`${url.origin} is not an approved origin for this plugin`);
    const now = Date.now();
    this.fetchTimes = this.fetchTimes.filter((t) => now - t < 60_000);
    if (this.runFetches >= FETCH_PER_RUN || this.fetchTimes.length >= FETCH_PER_MINUTE) return refuse("fetch rate limit reached");
    this.runFetches++;
    this.fetchTimes.push(now);
    this.health.fetches++;
    try {
      const r = await safeFetch(url.toString(), { method: "GET", maxRedirects: 0, allowPrivateNetwork: this.opts.privateNetwork, timeoutMs: 10_000, headers: { "user-agent": "SiteSense-plugin" }, fetchImpl: this.opts.fetchImpl });
      const reader = r.response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > FETCH_BODY_MAX) { await reader.cancel(); return refuse("response larger than 1 MB"); }
        chunks.push(value);
      }
      reply({ ok: true, status: r.response.status, headers: { "content-type": r.response.headers.get("content-type") ?? "" }, body: Buffer.concat(chunks).toString("utf8") });
    } catch (e) {
      refuse(`fetch failed: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  private kill(reason: PluginFailure) {
    const c = this.child;
    if (!c) return;
    this.killReason ??= reason;
    try { c.kill("SIGKILL"); } catch { /* already gone */ }
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, err?: Error) {
    if (this.child !== child) return;
    this.child = null;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    const oom = /heap out of memory|Reached heap limit|allocation failed/i.test(this.stderrTail);
    const reason = this.killReason ?? (oom
      ? new PluginFailure("memory-limit", `ran out of its ${this.opts.memoryMb} MB heap`)
      : new PluginFailure("crash", err ? `could not start: ${err.message}` : `exited (code ${code ?? "none"}${signal ? `, ${signal}` : ""})${this.stderrTail ? `: ${this.stderrTail.trim().split("\n").slice(-3).join(" | ").slice(0, 500)}` : ""}`));
    if (this.readyWait) { const w = this.readyWait; this.readyWait = null; w.reject(reason); }
    if (this.pending) { const p = this.pending; this.pending = null; p.reject(reason); }
  }

  private emitHealth() { this.opts.onHealth?.({ ...this.health }); }

  private disable(reason: string, kind: FailureKind) {
    this.health.disabled = true;
    this.health.disabledReason = reason;
    this.health.lastErrorKind = kind;
    this.stop();
    this.opts.log(`disabled: ${reason}`);
  }

  /** Records a failure; disables the plugin after too many in a row. */
  recordFailure(e: PluginFailure | Error) {
    const kind: FailureKind = e instanceof PluginFailure ? e.kind : "crash";
    const h = this.health;
    h.failures++;
    h.consecutiveFailures++;
    if (kind === "crash" || kind === "start") h.crashes++;
    if (kind === "timeout") h.timeouts++;
    if (kind === "memory-limit") h.memoryKills++;
    if (kind === "output-limit" || kind === "rate-limit") h.outputKills++;
    h.lastError = e.message.slice(0, 1000);
    h.lastErrorKind = kind;
    h.lastErrorAt = new Date().toISOString();
    if (kind === "integrity") { if (!h.disabled) this.disable(`integrity: ${e.message}`, kind); }
    else if (h.consecutiveFailures >= this.opts.maxConsecutiveFailures) this.disable(`${h.consecutiveFailures} failures in a row (last: ${kind}: ${h.lastError})`, kind);
    this.emitHealth();
  }

  /**
   * Runs every check of the plugin over one crawl. Results are shared by the checks of the same crawl
   * object, so the crawl is sent once per audit. Per check: findings, or the error that check raised.
   */
  runChecks(crawl: CrawlResult): Promise<Record<string, PluginFinding[] | Error>> {
    if (this.lastCrawl?.crawl === crawl) return this.lastCrawl.promise;
    const promise = this.runOnce(crawl);
    this.lastCrawl = { crawl, promise };
    // Checks of one audit all ask synchronously before the first await, so the shared result can be
    // dropped once it settles (it would otherwise keep the crawl in memory).
    const clear = () => { if (this.lastCrawl?.promise === promise) this.lastCrawl = null; };
    promise.then(clear, clear);
    return promise;
  }

  private async runOnce(crawl: CrawlResult): Promise<Record<string, PluginFinding[] | Error>> {
    if (this.health.disabled) throw new Error(`plugin disabled: ${this.health.disabledReason}`);
    const started = Date.now();
    this.health.runs++;
    try {
      if (!this.child) {
        if (this.registration) this.health.restarts++;
        const before = this.registration;
        const reg = await this.start();
        if (before && JSON.stringify(before.checks) !== JSON.stringify(reg.checks)) throw new PluginFailure("protocol", "registered different checks after a restart");
      }
      const payload = JSON.stringify({ t: "run", id: ++this.seq, crawl: crawlForPlugin(crawl) });
      if (payload.length > 256 * 1024 * 1024) throw new Error("This crawl is too large to send to an isolated plugin (256 MB).");
      this.runBytes = 0;
      this.runMessages = 0;
      this.runFetches = 0;
      const id = this.seq;
      const result = await this.withTimeout(new Promise<Extract<ChildMessage, { t: "result" }>>((resolve, reject) => {
        this.pending = { id, resolve, reject };
        this.child!.stdin!.write(payload + "\n");
      }), this.opts.timeoutMs, "did not finish its checks in time");
      this.pending = null;
      const out: Record<string, PluginFinding[] | Error> = {};
      const known = new Set(this.registration?.checks.map((c) => c.id));
      for (const [id, r] of Object.entries(result.results)) {
        if (!known.has(id)) throw new PluginFailure("protocol", "returned results for a check it did not register");
        if (!r.ok) { out[id] = new Error(r.error); continue; }
        try { out[id] = validateFindings(r.findings); } catch (e) { out[id] = e as Error; }
      }
      this.health.consecutiveFailures = 0;
      this.health.lastRunMs = Date.now() - started;
      this.emitHealth();
      return out;
    } catch (e) {
      this.pending = null;
      this.health.lastRunMs = Date.now() - started;
      this.recordFailure(e as Error);
      this.stop();
      throw e;
    }
  }

  /** Stops the child (it is started again on the next run unless disabled). */
  stop() {
    const c = this.child;
    if (!c) return;
    this.killReason ??= new PluginFailure("crash", "stopped by SiteSense");
    try { c.stdin?.end(); } catch { /* gone */ }
    try { c.kill("SIGKILL"); } catch { /* gone */ }
  }

  /** Re-enables a disabled plugin (administrator action); its next run starts a new process. */
  enable() {
    this.health.disabled = false;
    this.health.disabledReason = null;
    this.health.consecutiveFailures = 0;
    this.emitHealth();
  }

  /** The process id of the running child (tests). */
  get pid() { return this.child?.pid ?? null; }
}
