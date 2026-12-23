/**
 * Adapter factories by kind. Built-in: static, nextjs, wordpress. Plugins can register more.
 * Local adapters (a folder on the server) may only use folders under the operator's allowed roots.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { AdapterError, type SiteAdapter } from "./contract";
import { inside } from "./fs-safe";
import { NextJsAdapter } from "./nextjs";
import { StaticHtmlAdapter } from "./static";
import { WordPressAdapter, wordpressSiteUrl } from "./wordpress";

export interface AdapterOpenContext {
  /** The website's URL in SiteSense. */
  siteUrl: string;
  /** Decrypted credential, for remote adapters. */
  secret?: string | null;
}

export interface AdapterFactory {
  kind: string;
  label: string;
  /** "folder": config.root is a local folder (checked against allowed roots). "remote": uses a stored credential. */
  location: "folder" | "remote";
  open(config: Record<string, unknown>, ctx: AdapterOpenContext): Promise<SiteAdapter>;
}

const BUILT_IN: AdapterFactory[] = [
  { kind: "static", label: "Static HTML folder", location: "folder", open: (c, ctx) => StaticHtmlAdapter.open({ root: String(c.root ?? ""), origin: ctx.siteUrl }) },
  { kind: "nextjs", label: "Next.js project", location: "folder", open: (c) => NextJsAdapter.open({ root: String(c.root ?? "") }) },
  {
    kind: "wordpress", label: "WordPress (REST API)", location: "remote",
    open: async (c, ctx) => {
      if (!ctx.secret) throw new AdapterError("The WordPress Application Password is missing; connect the site again.", "auth");
      const allow = c.allowPrivateNetwork === true;
      return new WordPressAdapter({ siteUrl: wordpressSiteUrl(String(c.siteUrl ?? ""), allow), username: String(c.username ?? ""), appPassword: ctx.secret, allowPrivateNetwork: allow });
    },
  },
];
// Process-wide (globalThis), so registrations made through one bundled copy of this module (Next.js
// can give each route its own) are seen by all of them.
const extra: AdapterFactory[] = ((globalThis as Record<symbol, unknown>)[Symbol.for("sitesense.adapters")] ??= []) as AdapterFactory[];

export function listAdapterFactories(): readonly AdapterFactory[] { return [...BUILT_IN, ...extra]; }
export function getAdapterFactory(kind: string) { return listAdapterFactories().find((f) => f.kind === kind); }

/** Registers an adapter kind (plugins). Returns a function that removes it. */
export function registerAdapter(f: AdapterFactory): () => void {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(f.kind)) throw new Error(`Adapter kind "${f.kind}" must be lowercase letters, digits and dashes`);
  if (getAdapterFactory(f.kind)) throw new Error(`Adapter kind "${f.kind}" is already registered`);
  extra.push(f);
  return () => { const i = extra.indexOf(f); if (i >= 0) extra.splice(i, 1); };
}

/** Allowed parent folders for local adapters: SITESENSE_ADAPTER_ROOTS (path-delimited), else <data dir>/sites. */
export function allowedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.SITESENSE_ADAPTER_ROOTS?.trim();
  if (raw) return raw.split(process.platform === "win32" ? ";" : ":").map((s) => s.trim()).filter((s) => isAbsolute(s)).map((s) => resolve(s));
  return [resolve(env.SITESENSE_DATA_DIR || ".sitesense-data", "sites")];
}

/** Resolves a folder and checks that its real path is inside one of the allowed roots. */
export async function checkAllowedRoot(root: string, roots: string[]): Promise<string> {
  if (!root || !isAbsolute(root)) throw new AdapterError("Give the absolute path of the project folder.", "unsafe");
  let real: string;
  try { real = await realpath(root); } catch { throw new AdapterError("The folder does not exist on the server.", "not-found"); }
  for (const r of roots) {
    const rr = await realpath(r).catch(() => null);
    if (rr && inside(rr, real) && rr !== real) return real;
  }
  throw new AdapterError(`The folder must be inside ${roots.join(" or ")} (set SITESENSE_ADAPTER_ROOTS to allow other parent folders).`, "unsafe");
}
