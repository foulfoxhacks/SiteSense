/**
 * Plugin SDK. A plugin is a folder in the operator's plugin folder (SITESENSE_PLUGIN_DIR) whose module
 * default-exports `definePlugin({ name, version, setup })`. In `setup` it may register audit checks,
 * and (trusted plugins only) integration providers and framework adapters.
 *
 * TRUST (see docs/plugins.md):
 * - **Untrusted (the default)**: the plugin runs in its own Node.js process under the permission model
 *   (isolated.ts): it can read only its own folder, gets only the capabilities its manifest declares and
 *   the administrator's policy approves, has no environment, and talks to SiteSense through validated
 *   messages. It needs a manifest and, unless the policy allows unsigned plugins or pins its hash, a
 *   signature by a key the policy trusts.
 * - **Trusted**: an administrator marks the plugin trusted in the policy and pins its hash or trusts
 *   its signer. It then runs inside the SiteSense server and worker processes with their full
 *   privileges: database access, stored credentials (once decrypted in memory), the file system and the
 *   network. There is no sandbox for trusted plugins.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { registerAdapter, type AdapterFactory } from "@sitesense/adapters";
import { registerProvider, type ProviderEntry } from "@sitesense/integrations";
import { registerAsyncAuditCheck, registerAuditCheck, type AuditCheck } from "@sitesense/site-audit";
import { IsolatedPlugin, isolationSupport, type PluginHealth } from "./isolated";
import { verifyPlugin, type IntegrityStatus } from "./integrity";
import { loadPolicy, readManifest, type Capability, type PluginPolicy } from "./policy";

export * from "./integrity";
export * from "./policy";
export { isolationSupport, setIsolationSupportForTests, permissionArgs, emptyHealth, IsolatedPlugin, type IsolationSupport, type PluginHealth, type FailureKind } from "./isolated";

export const PLUGIN_API_VERSION = 1;
export const PLUGIN_TRUST_WARNING = "Trusted plugins run inside SiteSense with its full privileges (database, stored credentials, files, network). There is no sandbox for trusted plugins: mark a plugin trusted only after reading it.";

export interface PluginApi {
  /** The plugin API version this server provides. */
  readonly apiVersion: number;
  /** Check ids are prefixed with "plugin.<name>." automatically. */
  registerCheck(check: Omit<AuditCheck, "id"> & { id: string }): void;
  registerProvider(provider: ProviderEntry): void;
  registerAdapter(factory: AdapterFactory): void;
  log(message: string): void;
  /** Isolated plugins only: true. */
  readonly isolated?: boolean;
  /** Isolated plugins only: the capabilities granted. */
  readonly capabilities?: readonly Capability[];
  /** Isolated plugins with the net.fetch capability: GET through SiteSense, approved origins only. */
  fetch?(url: string): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}

export interface SiteSensePlugin {
  name: string;
  version: string;
  /** Lowest plugin API version the plugin needs. */
  apiVersion?: number;
  setup(api: PluginApi): void | Promise<void>;
}

/** Identity helper for typed plugins. */
export const definePlugin = (p: SiteSensePlugin): SiteSensePlugin => p;

export interface LoadedPlugin {
  name: string;
  version: string;
  path: string;
  checks: string[];
  providers: string[];
  adapters: string[];
  error: string | null;
  /** How it runs: in-process (trusted), in its own process (isolated), or not at all. */
  mode?: "trusted" | "isolated" | "refused";
  /** The load decision in words (also logged). */
  decision?: string;
  integrity?: { status: IntegrityStatus; treeHash: string | null; keyId: string | null; reason: string };
  capabilities?: { declared: Capability[]; granted: Capability[]; denied: Capability[]; network: string[] };
  health?: PluginHealth;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ENTRIES = ["plugin.mjs", "plugin.js", "index.mjs", "index.js"];

async function entryOf(dir: string): Promise<string | null> {
  const pkg = await readFile(join(dir, "package.json"), "utf8").then((t) => JSON.parse(t) as { main?: string }).catch(() => null);
  const candidates = pkg?.main ? [pkg.main, ...ENTRIES] : ENTRIES;
  for (const c of candidates) {
    const p = resolve(dir, c);
    if (!p.startsWith(resolve(dir))) continue;
    if ((await stat(p).catch(() => null))?.isFile()) return p;
  }
  return null;
}

/** Validates and runs one plugin module. Registrations are undone if setup fails part-way. */
export async function installPlugin(mod: unknown, path: string): Promise<LoadedPlugin> {
  const p = (mod as { default?: unknown })?.default as SiteSensePlugin | undefined;
  const out: LoadedPlugin = { name: "?", version: "?", path, checks: [], providers: [], adapters: [], error: null };
  if (!p || typeof p !== "object" || typeof p.setup !== "function") return { ...out, error: "The module's default export is not a plugin (use definePlugin({ name, version, setup }))." };
  if (typeof p.name !== "string" || !NAME.test(p.name)) return { ...out, error: "The plugin name must be lowercase letters, digits and dashes." };
  out.name = p.name;
  out.version = typeof p.version === "string" ? p.version.slice(0, 40) : "?";
  if ((p.apiVersion ?? 1) > PLUGIN_API_VERSION) return { ...out, error: `Needs plugin API ${p.apiVersion}; this server provides ${PLUGIN_API_VERSION}.` };
  if (loaded.some((l) => l.name === p.name && !l.error)) return { ...out, error: `A plugin named ${p.name} is already loaded.` };
  const undo: Array<() => void> = [];
  const api: PluginApi = {
    apiVersion: PLUGIN_API_VERSION,
    registerCheck: (c) => {
      const id = `plugin.${p.name}.${c.id}`;
      undo.push(registerAuditCheck({ ...c, id }));
      out.checks.push(id);
    },
    registerProvider: (prov) => { undo.push(registerProvider(prov)); out.providers.push(prov.id); },
    registerAdapter: (f) => { undo.push(registerAdapter(f)); out.adapters.push(f.kind); },
    log: (m) => console.error(`[plugin ${p.name}] ${String(m).slice(0, 500)}`),
  };
  try {
    await p.setup(api);
  } catch (e) {
    for (const u of undo.reverse()) u();
    return { ...out, checks: [], providers: [], adapters: [], error: `setup failed: ${(e as Error).message}` };
  }
  undoAll.push(...undo);
  return out;
}

// Process-wide, like the registries, so the web app loads plugins once whichever route asks first.
const gp = globalThis as Record<symbol, unknown>;
const loaded = (gp[Symbol.for("sitesense.plugins")] ??= []) as LoadedPlugin[];
const undoAll = (gp[Symbol.for("sitesense.pluginUndo")] ??= []) as Array<() => void>;
const LOADING = Symbol.for("sitesense.pluginsLoading");

const healthListeners = (gp[Symbol.for("sitesense.pluginHealthListeners")] ??= new Set<() => void>()) as Set<() => void>;
/** Calls `fn` whenever an isolated plugin's health changes in this process. Returns an unsubscribe function. */
export function onPluginHealthChange(fn: () => void): () => void {
  healthListeners.add(fn);
  return () => { healthListeners.delete(fn); };
}

/** This process's plugin decisions and health as rows for the plugin_status table. */
export function pluginStatusRows(list: LoadedPlugin[], processKind: "web" | "worker" | "cli") {
  return list.map((p) => {
    const folder = basename(p.path);
    return {
      key: folder,
      processKind,
      name: (p.name === "?" ? folder : p.name).slice(0, 100),
      version: p.version.slice(0, 40),
      mode: p.mode ?? (p.error ? "refused" as const : "trusted" as const),
      decision: (p.decision ?? (p.error ? `refused: ${p.error}` : "trusted (in-process, full privileges)")).slice(0, 2000),
      detail: { folder, path: p.path, error: p.error, integrity: p.integrity ?? null, capabilities: p.capabilities ?? null, checks: p.checks, providers: p.providers, adapters: p.adapters } as Record<string, unknown>,
      health: p.health ? { ...p.health } as Record<string, unknown> : null,
    };
  });
}

const isolatedByName = (gp[Symbol.for("sitesense.isolatedPlugins")] ??= new Map<string, IsolatedPlugin>()) as Map<string, IsolatedPlugin>;

export interface LoadOptions {
  /** The administrator's policy; read from SITESENSE_PLUGIN_POLICY when not given. */
  policy?: PluginPolicy;
  /** Called whenever an isolated plugin's health changes (the worker persists it). */
  onHealth?: (name: string, health: PluginHealth) => void;
  /** Test hook for net.fetch. */
  fetchImpl?: typeof fetch;
}

const refused = (name: string, path: string, reason: string, extra: Partial<LoadedPlugin> = {}): LoadedPlugin =>
  ({ name, version: "?", path, checks: [], providers: [], adapters: [], error: reason, mode: "refused", decision: `refused: ${reason}`, ...extra });

/** Decides how one plugin folder runs, and loads it. Never throws for plugin content. */
async function loadOne(folder: string, path: string, policy: PluginPolicy, o: LoadOptions): Promise<LoadedPlugin> {
  const entryPolicy = Object.hasOwn(policy.plugins, folder) ? policy.plugins[folder] : undefined;
  if (entryPolicy?.enabled === false) return refused(folder, path, "Disabled in the plugin policy.");
  let manifest;
  try { manifest = await readManifest(path); } catch (e) { return refused(folder, path, (e as Error).message); }
  const integ = await verifyPlugin(path, policy.trustedKeys, manifest ? { name: manifest.name } : undefined);
  const integrity = { status: integ.status, treeHash: integ.treeHash, keyId: integ.keyId, reason: integ.reason };
  if (integ.status === "tampered") return refused(folder, path, `Integrity check failed: ${integ.reason}`, { integrity });
  const pinned = !!entryPolicy?.sha256 && entryPolicy.sha256 === integ.treeHash;
  if (entryPolicy?.sha256 && !pinned) return refused(folder, path, `Its files do not match the hash pinned in the plugin policy (now ${integ.treeHash}).`, { integrity });

  if (entryPolicy?.trusted) {
    if (!pinned && integ.status !== "signed") return refused(folder, path, "Marked trusted, but it has neither a pinned sha256 that matches nor a signature by a trusted key.", { integrity });
    const entry = manifest ? resolve(path, manifest.entry) : await entryOf(path);
    if (!entry || !(entry + sep).startsWith(resolve(path) + sep) && entry !== resolve(path)) return refused(folder, path, "No plugin.mjs, plugin.js, index.mjs, index.js or package.json main.", { integrity });
    let mod: unknown;
    // The hints keep bundlers (the web app is built by Next.js) from rewriting this runtime import.
    try { mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(entry).href); } catch (e) { return refused(folder, path, `could not be loaded: ${(e as Error).message}`, { integrity, decision: undefined }); }
    const r = await installPlugin(mod, path);
    return { ...r, mode: r.error ? "refused" : "trusted", integrity, decision: r.error ? `refused: ${r.error}` : `trusted (in-process, full privileges); ${pinned ? "hash pinned by the policy" : integ.reason}` };
  }

  // Untrusted: isolated, with a manifest, a signature (or explicit policy approval) and capabilities.
  if (integ.status !== "signed" && !pinned && !policy.allowUnsigned) {
    return refused(folder, path, integ.status === "unknown-key" ? `${integ.reason} Add the key to trustedKeys, pin the plugin's sha256, or allow unsigned plugins.` : "It is not signed. Sign it with a key in the policy's trustedKeys, pin its sha256 in the policy, or set allowUnsigned (it still runs isolated).", { integrity });
  }
  if (!manifest) return refused(folder, path, "Isolated plugins need a sitesense-plugin.json manifest that declares their capabilities.", { integrity });
  if (manifest.name !== folder) return refused(folder, path, `The manifest names the plugin "${manifest.name}"; its folder must have the same name.`, { integrity });
  if (manifest.apiVersion > PLUGIN_API_VERSION) return refused(folder, path, `Needs plugin API ${manifest.apiVersion}; this server provides ${PLUGIN_API_VERSION}.`, { integrity });
  if (loaded.some((l) => l.name === manifest.name && !l.error)) return refused(folder, path, `A plugin named ${manifest.name} is already loaded.`, { integrity });
  const sup = isolationSupport();
  if (!sup.permissionFlag || !sup.moduleHooks) return refused(folder, path, `This Node.js (${sup.node}) cannot isolate plugins: it needs the permission model and module.registerHooks (Node.js 22.15 or later).`, { integrity });
  if (!sup.nativeNetworkDenial && !policy.allowWeakNetworkIsolation) {
    return refused(folder, path, `This Node.js (${sup.node}) cannot deny network access to a plugin process (Node.js 25 or later can). Upgrade Node.js, or set allowWeakNetworkIsolation in the plugin policy to rely on SiteSense's in-process guard only.`, { integrity });
  }
  const approved = entryPolicy?.capabilities ?? policy.defaultCapabilities;
  const granted = manifest.capabilities.filter((c) => approved.includes(c));
  const denied = manifest.capabilities.filter((c) => !approved.includes(c));
  const network = granted.includes("net.fetch") ? manifest.network.filter((u) => (entryPolicy?.network ?? []).includes(u)) : [];
  const capabilities = { declared: manifest.capabilities, granted, denied, network };
  const entry = resolve(path, manifest.entry);
  if (!(entry + sep).startsWith(resolve(path) + sep) && entry !== resolve(path)) return refused(folder, path, "The manifest's entry is outside the plugin folder.", { integrity, capabilities });
  const loadHash = integ.treeHash;
  const iso = new IsolatedPlugin({
    name: manifest.name, dir: resolve(path), entry, apiVersion: PLUGIN_API_VERSION, grants: granted, network,
    privateNetwork: entryPolicy?.privateNetwork === true, timeoutMs: entryPolicy?.timeoutMs ?? 10_000, memoryMb: entryPolicy?.memoryMb ?? 128,
    maxConsecutiveFailures: policy.maxConsecutiveFailures,
    // Before every (re)start: the files must still be the ones checked at load.
    verify: async () => {
      const now = await verifyPlugin(path, policy.trustedKeys, { name: manifest.name });
      if (now.status === "tampered") return now.reason;
      return now.treeHash === loadHash ? null : "Its files changed after it was loaded.";
    },
    log: (m) => console.error(`[plugin ${manifest.name}] ${m.slice(0, 500)}`),
    onHealth: (h) => { o.onHealth?.(manifest.name, h); for (const l of healthListeners) { try { l(); } catch { /* a listener must not break a run */ } } },
    fetchImpl: o.fetchImpl,
  });
  let reg;
  try { reg = await iso.start(); } catch (e) {
    iso.stop();
    return refused(folder, path, (e as Error).message.startsWith("setup failed") ? (e as Error).message : `could not start isolated: ${(e as Error).message}`, { integrity, capabilities, name: manifest.name, version: manifest.version, health: { ...iso.health } });
  }
  if (reg.name !== manifest.name) { iso.stop(); return refused(folder, path, `The module calls itself "${reg.name}" but the manifest says "${manifest.name}".`, { integrity, capabilities }); }
  const out: LoadedPlugin = { name: manifest.name, version: manifest.version, path, checks: [], providers: [], adapters: [], error: null, mode: "isolated", integrity, capabilities,
    decision: `isolated (own process, permission model${sup.nativeNetworkDenial ? ", network denied by Node.js" : ", network blocked by SiteSense's in-process guard only"}); ${pinned ? "hash pinned by the policy" : integ.status === "signed" ? integ.reason : "unsigned, allowed by the policy"}; granted: ${granted.join(", ") || "nothing"}${denied.length ? `; denied: ${denied.join(", ")}` : ""}` };
  const undo: Array<() => void> = [];
  try {
    for (const c of reg.checks) {
      const id = `plugin.${manifest.name}.${c.id}`;
      undo.push(registerAsyncAuditCheck({
        id, category: c.category as AuditCheck["category"], title: c.title,
        run: async (crawl) => {
          const r = await iso.runChecks(crawl);
          const v = r[c.id];
          if (v instanceof Error) throw v;
          return v ?? [];
        },
      }));
      out.checks.push(id);
    }
  } catch (e) {
    for (const u of undo.reverse()) u();
    iso.stop();
    return refused(folder, path, `setup failed: ${(e as Error).message}`, { integrity, capabilities });
  }
  undoAll.push(...undo, () => { iso.stop(); isolatedByName.delete(manifest.name); });
  isolatedByName.set(manifest.name, iso);
  return out;
}

/**
 * Loads every plugin in `dir` (one subfolder each) under the policy. Failures are reported per plugin
 * and never stop the others or the server.
 */
export async function loadPlugins(dir: string, o: LoadOptions = {}): Promise<LoadedPlugin[]> {
  const root = resolve(dir);
  const policy = o.policy ?? await loadPolicy();
  const names = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name).sort();
  const results: LoadedPlugin[] = [];
  for (const n of names) {
    const r = await loadOne(n, join(root, n), policy, o);
    results.push(r);
    loaded.push(r);
  }
  if (results.some((r) => r.mode === "trusted")) console.error(`SiteSense loaded ${results.filter((r) => r.mode === "trusted").length} trusted plugin(s) from ${root}. ${PLUGIN_TRUST_WARNING}`);
  for (const r of results) console.error(`SiteSense plugin ${r.name}: ${r.decision ?? (r.error ? `refused: ${r.error}` : "loaded")}`);
  return results;
}

/** Loads the folder in SITESENSE_PLUGIN_DIR once per process (nothing when it is not set). */
export function ensurePluginsLoaded(env: NodeJS.ProcessEnv = process.env, o: Omit<LoadOptions, "policy"> = {}): Promise<LoadedPlugin[]> {
  if (!env.SITESENSE_PLUGIN_DIR) return Promise.resolve([]);
  const dir = env.SITESENSE_PLUGIN_DIR;
  return ((gp[LOADING] as Promise<LoadedPlugin[]> | undefined) ??= loadPolicy(env).then((policy) => loadPlugins(dir, { ...o, policy }), (e) => {
    console.error(`SiteSense plugin policy ${env.SITESENSE_PLUGIN_POLICY} could not be read; no plugins loaded: ${(e as Error).message}`);
    return [] as LoadedPlugin[];
  }));
}

export const listLoadedPlugins = (): LoadedPlugin[] => loaded.map((l) => {
  const iso = l.mode === "isolated" ? isolatedByName.get(l.name) : undefined;
  return { ...l, ...(iso ? { health: { ...iso.health } } : {}) };
});

/** The running isolated plugin of this name (tests and diagnostics). */
export const isolatedPlugin = (name: string): IsolatedPlugin | undefined => isolatedByName.get(name);

/** Re-enables an isolated plugin that was disabled after failures (in this process). */
export function enablePlugin(name: string): boolean {
  const iso = isolatedByName.get(name);
  if (!iso) return false;
  iso.enable();
  return true;
}

/** Removes every registration made by loaded plugins (tests, and reloading after changes). */
export function unloadPlugins() {
  for (const u of undoAll.splice(0).reverse()) u();
  loaded.splice(0);
  delete gp[LOADING];
}
