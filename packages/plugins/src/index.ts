/**
 * Plugin SDK. A plugin is a JavaScript module in the operator's plugin folder (SITESENSE_PLUGIN_DIR)
 * whose default export is `definePlugin({ name, version, setup })`. In `setup` it may register:
 *
 * - audit checks (run after the built-in checks on every crawl),
 * - integration providers (the same contract as the built-in ones),
 * - framework adapters (new kinds of site that remediation can change).
 *
 * TRUST: plugins run inside the SiteSense server and worker processes with their full privileges:
 * database access, stored credentials (once decrypted in memory), the file system and the network.
 * There is no sandbox. Install only plugins you have read or whose author you trust, the same as any
 * other server-side code.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { registerAdapter, type AdapterFactory } from "@sitesense/adapters";
import { registerProvider, type ProviderEntry } from "@sitesense/integrations";
import { registerAuditCheck, type AuditCheck } from "@sitesense/site-audit";

export const PLUGIN_API_VERSION = 1;
export const PLUGIN_TRUST_WARNING = "Plugins run inside SiteSense with its full privileges (database, stored credentials, files, network). There is no sandbox: install only plugins you have read or trust.";

export interface PluginApi {
  /** The plugin API version this server provides. */
  readonly apiVersion: number;
  /** Check ids are prefixed with "plugin.<name>." automatically. */
  registerCheck(check: Omit<AuditCheck, "id"> & { id: string }): void;
  registerProvider(provider: ProviderEntry): void;
  registerAdapter(factory: AdapterFactory): void;
  log(message: string): void;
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

/**
 * Loads every plugin in `dir` (each a subfolder with plugin.mjs, plugin.js, index.mjs, index.js or a
 * package.json "main"). Failures are reported per plugin and never stop the others or the server.
 */
export async function loadPlugins(dir: string): Promise<LoadedPlugin[]> {
  const root = resolve(dir);
  const names = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name).sort();
  const results: LoadedPlugin[] = [];
  for (const n of names) {
    const path = join(root, n);
    const entry = await entryOf(path);
    if (!entry) { results.push({ name: n, version: "?", path, checks: [], providers: [], adapters: [], error: "No plugin.mjs, plugin.js, index.mjs, index.js or package.json main." }); continue; }
    let mod: unknown;
    // The hints keep bundlers (the web app is built by Next.js) from rewriting this runtime import.
    try { mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(entry).href); } catch (e) { results.push({ name: n, version: "?", path, checks: [], providers: [], adapters: [], error: `could not be loaded: ${(e as Error).message}` }); continue; }
    results.push(await installPlugin(mod, path));
  }
  loaded.push(...results);
  if (results.some((r) => !r.error)) console.error(`SiteSense loaded ${results.filter((r) => !r.error).length} plugin(s) from ${root}. ${PLUGIN_TRUST_WARNING}`);
  for (const r of results.filter((x) => x.error)) console.error(`SiteSense plugin ${r.name} not loaded: ${r.error}`);
  return results;
}

/** Loads the folder in SITESENSE_PLUGIN_DIR once per process (nothing when it is not set). */
export function ensurePluginsLoaded(env: NodeJS.ProcessEnv = process.env): Promise<LoadedPlugin[]> {
  if (!env.SITESENSE_PLUGIN_DIR) return Promise.resolve([]);
  return ((gp[LOADING] as Promise<LoadedPlugin[]> | undefined) ??= loadPlugins(env.SITESENSE_PLUGIN_DIR));
}

export const listLoadedPlugins = (): LoadedPlugin[] => loaded.map((l) => ({ ...l }));

/** Removes every registration made by loaded plugins (tests, and reloading after changes). */
export function unloadPlugins() {
  for (const u of undoAll.splice(0).reverse()) u();
  loaded.splice(0);
  delete gp[LOADING];
}
