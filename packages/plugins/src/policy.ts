/**
 * The administrator's plugin policy (a JSON file named by SITESENSE_PLUGIN_POLICY) and plugin
 * manifests (`sitesense-plugin.json` in each plugin folder).
 *
 * Defaults are the safe ones: every plugin is untrusted and runs isolated; unsigned plugins are
 * refused; a plugin gets only capabilities it declares AND the policy approves.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import { parsePublicKey } from "./integrity";

export const MANIFEST_FILE = "sitesense-plugin.json";

export const CAPABILITIES = {
  "crawl.read": "Receive the crawl being audited: page URLs, statuses, response headers (without Set-Cookie), extracted titles, headings, text blocks and links.",
  "findings.emit": "Return audit findings, which SiteSense stores under the plugin's own check ids.",
  "net.fetch": "Ask SiteSense to fetch a URL with GET on the plugin's behalf, only on origins the policy allows, with private addresses refused unless the policy allows them.",
} as const;
export type Capability = keyof typeof CAPABILITIES;
const isCapability = (c: unknown): c is Capability => typeof c === "string" && Object.hasOwn(CAPABILITIES, c);

export interface PluginManifest {
  name: string;
  version: string;
  apiVersion: number;
  entry: string;
  capabilities: Capability[];
  /** Origins the plugin wants to reach through net.fetch. */
  network: string[];
}

export interface PluginPolicyEntry {
  /** Run in-process with full privileges. Needs a pinned `sha256` or a trusted signature. */
  trusted?: boolean;
  /** Tree hash the administrator approved (`sitesense plugins hash <dir>`). */
  sha256?: string;
  /** Capabilities approved for this plugin (replaces `defaultCapabilities`). */
  capabilities?: Capability[];
  /** Origins approved for net.fetch (intersected with the manifest's). */
  network?: string[];
  /** Allow net.fetch to private and loopback addresses (local development only). */
  privateNetwork?: boolean;
  enabled?: boolean;
  timeoutMs?: number;
  memoryMb?: number;
}

export interface PluginPolicy {
  /** Run untrusted plugins that have no signature (still isolated). Default false. */
  allowUnsigned: boolean;
  /** Publisher public keys (ed25519, PEM or raw base64). */
  trustedKeys: KeyObject[];
  /** Capabilities granted to plugins without their own entry, when declared. */
  defaultCapabilities: Capability[];
  /**
   * Node.js before 25 cannot deny network access through the permission model. Isolated plugins are
   * refused there unless this is set, in which case only SiteSense's in-process guard blocks network
   * modules (weaker; see docs/plugins.md).
   */
  allowWeakNetworkIsolation: boolean;
  /** Consecutive failures (crash, timeout, limit, protocol violation) before a plugin is disabled. */
  maxConsecutiveFailures: number;
  plugins: Record<string, PluginPolicyEntry>;
  /** Where the policy came from, for display. */
  source: string;
}

export const DEFAULT_POLICY: PluginPolicy = {
  allowUnsigned: false,
  trustedKeys: [],
  defaultCapabilities: ["crawl.read", "findings.emit"],
  allowWeakNetworkIsolation: false,
  maxConsecutiveFailures: 3,
  plugins: {},
  source: "built-in defaults",
};

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const origin = (u: string) => { const x = new URL(u); if (x.protocol !== "https:" && x.protocol !== "http:") throw new Error(`${u} is not an http(s) origin`); return x.origin; };

/** Parses a policy object (from JSON). Throws with the reason on anything invalid: a bad policy must not load plugins. */
export function parsePolicy(raw: unknown, source = "inline"): PluginPolicy {
  if (!isObj(raw)) throw new Error("The plugin policy must be a JSON object.");
  const caps = (v: unknown, where: string): Capability[] => {
    if (!Array.isArray(v) || !v.every(isCapability)) throw new Error(`${where} must list known capabilities (${Object.keys(CAPABILITIES).join(", ")}).`);
    return [...new Set(v)];
  };
  const plugins: Record<string, PluginPolicyEntry> = {};
  if (raw.plugins !== undefined) {
    if (!isObj(raw.plugins)) throw new Error("plugins must be an object keyed by plugin folder name.");
    for (const [name, e] of Object.entries(raw.plugins)) {
      if (!NAME.test(name) || !isObj(e)) throw new Error(`plugins.${name} is invalid.`);
      const entry: PluginPolicyEntry = {};
      if (e.trusted !== undefined) { if (typeof e.trusted !== "boolean") throw new Error(`plugins.${name}.trusted must be true or false.`); entry.trusted = e.trusted; }
      if (e.sha256 !== undefined) { if (typeof e.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(e.sha256)) throw new Error(`plugins.${name}.sha256 must be 64 hex digits.`); entry.sha256 = e.sha256; }
      if (e.capabilities !== undefined) entry.capabilities = caps(e.capabilities, `plugins.${name}.capabilities`);
      if (e.network !== undefined) { if (!Array.isArray(e.network)) throw new Error(`plugins.${name}.network must be a list of origins.`); entry.network = e.network.map((u) => origin(String(u))); }
      if (e.privateNetwork !== undefined) entry.privateNetwork = e.privateNetwork === true;
      if (e.enabled !== undefined) entry.enabled = e.enabled !== false;
      if (e.timeoutMs !== undefined) { const n = Number(e.timeoutMs); if (!(n >= 100 && n <= 300_000)) throw new Error(`plugins.${name}.timeoutMs must be 100 to 300000.`); entry.timeoutMs = n; }
      if (e.memoryMb !== undefined) { const n = Number(e.memoryMb); if (!(n >= 16 && n <= 4096)) throw new Error(`plugins.${name}.memoryMb must be 16 to 4096.`); entry.memoryMb = n; }
      plugins[name] = entry;
    }
  }
  const keys = raw.trustedKeys === undefined ? [] : Array.isArray(raw.trustedKeys) ? raw.trustedKeys.map((k, i) => {
    const text = typeof k === "string" ? k : isObj(k) && typeof k.publicKey === "string" ? k.publicKey : null;
    if (!text) throw new Error(`trustedKeys[${i}] must be a public key or { publicKey }.`);
    return parsePublicKey(text);
  }) : (() => { throw new Error("trustedKeys must be a list."); })();
  const n = raw.maxConsecutiveFailures === undefined ? DEFAULT_POLICY.maxConsecutiveFailures : Number(raw.maxConsecutiveFailures);
  if (!(Number.isInteger(n) && n >= 1 && n <= 100)) throw new Error("maxConsecutiveFailures must be 1 to 100.");
  return {
    allowUnsigned: raw.allowUnsigned === true,
    trustedKeys: keys,
    defaultCapabilities: raw.defaultCapabilities === undefined ? [...DEFAULT_POLICY.defaultCapabilities] : caps(raw.defaultCapabilities, "defaultCapabilities"),
    allowWeakNetworkIsolation: raw.allowWeakNetworkIsolation === true,
    maxConsecutiveFailures: n,
    plugins,
    source,
  };
}

/** Reads SITESENSE_PLUGIN_POLICY (a JSON file). Without it, the safe defaults apply. */
export async function loadPolicy(env: NodeJS.ProcessEnv = process.env): Promise<PluginPolicy> {
  const file = env.SITESENSE_PLUGIN_POLICY;
  if (!file) return { ...DEFAULT_POLICY, trustedKeys: [], plugins: {} };
  const text = await readFile(file, "utf8");
  return parsePolicy(JSON.parse(text), file);
}

/** Reads and validates a plugin's manifest. Returns null when there is none. */
export async function readManifest(dir: string): Promise<PluginManifest | null> {
  const text = await readFile(join(dir, MANIFEST_FILE), "utf8").catch(() => null);
  if (text === null) return null;
  let m: unknown;
  try { m = JSON.parse(text); } catch { throw new Error(`${MANIFEST_FILE} is not valid JSON.`); }
  if (!isObj(m)) throw new Error(`${MANIFEST_FILE} must be an object.`);
  if (typeof m.name !== "string" || !NAME.test(m.name)) throw new Error("The plugin name must be lowercase letters, digits and dashes.");
  if (typeof m.version !== "string" || m.version.length > 40) throw new Error(`${MANIFEST_FILE}: version must be a short string.`);
  const entry = m.entry === undefined ? "plugin.mjs" : m.entry;
  if (typeof entry !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(entry) || entry.split("/").some((s) => s === ".." || s === "") ) throw new Error(`${MANIFEST_FILE}: entry must be a relative path inside the plugin folder.`);
  const caps = m.capabilities ?? [];
  if (!Array.isArray(caps) || !caps.every(isCapability)) throw new Error(`${MANIFEST_FILE}: capabilities must be from ${Object.keys(CAPABILITIES).join(", ")}.`);
  const net = m.network ?? [];
  if (!Array.isArray(net) || net.length > 20) throw new Error(`${MANIFEST_FILE}: network must be a list of up to 20 origins.`);
  return {
    name: m.name,
    version: m.version,
    apiVersion: m.apiVersion === undefined ? 1 : Number(m.apiVersion),
    entry,
    capabilities: [...new Set(caps)],
    network: net.map((u) => origin(String(u))),
  };
}
