/**
 * Adapter factories by kind. Built-in: static, nextjs, astro, nuxt, sveltekit, express, cloudflare,
 * wordpress. Plugins can register more. Local adapters (a folder on the server) may only use folders
 * under the operator's allowed roots. Every built-in factory declares its capability matrix row.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { AstroAdapter, ASTRO_CAPABILITIES } from "./astro";
import { supportsOf, undeclaredMatrix, type CapabilityMatrix } from "./capabilities";
import { CloudflareAdapter, CLOUDFLARE_CAPABILITIES } from "./cloudflare";
import { AdapterError, type SiteAdapter } from "./contract";
import { ExpressAdapter, EXPRESS_CAPABILITIES } from "./express";
import { inside } from "./fs-safe";
import { NextJsAdapter, NEXT_CAPABILITIES } from "./nextjs";
import { NuxtAdapter, NUXT_CAPABILITIES } from "./nuxt";
import type { PatchKind } from "./ops";
import { StaticHtmlAdapter, STATIC_CAPABILITIES } from "./static";
import { SvelteKitAdapter, SVELTEKIT_CAPABILITIES } from "./sveltekit";
import { WordPressAdapter, WORDPRESS_CAPABILITIES, wordpressSiteUrl } from "./wordpress";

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
  /** What the adapter can do, per operation (built-in adapters always declare it; plugins may). */
  capabilities?: CapabilityMatrix;
  /** For plugins without a matrix: the operations they claim. */
  supports?: readonly PatchKind[];
  open(config: Record<string, unknown>, ctx: AdapterOpenContext): Promise<SiteAdapter>;
}

const root = (c: Record<string, unknown>) => String(c.root ?? "");
const BUILT_IN: AdapterFactory[] = [
  { kind: "static", label: "Static HTML folder", location: "folder", capabilities: STATIC_CAPABILITIES, open: (c, ctx) => StaticHtmlAdapter.open({ root: root(c), origin: ctx.siteUrl }) },
  { kind: "nextjs", label: "Next.js project", location: "folder", capabilities: NEXT_CAPABILITIES, open: (c) => NextJsAdapter.open({ root: root(c) }) },
  { kind: "astro", label: "Astro project", location: "folder", capabilities: ASTRO_CAPABILITIES, open: (c) => AstroAdapter.open({ root: root(c) }) },
  { kind: "nuxt", label: "Nuxt project", location: "folder", capabilities: NUXT_CAPABILITIES, open: (c) => NuxtAdapter.open({ root: root(c) }) },
  { kind: "sveltekit", label: "SvelteKit project", location: "folder", capabilities: SVELTEKIT_CAPABILITIES, open: (c) => SvelteKitAdapter.open({ root: root(c) }) },
  { kind: "express", label: "Express app (static files)", location: "folder", capabilities: EXPRESS_CAPABILITIES, open: (c, ctx) => ExpressAdapter.open({ root: root(c), origin: ctx.siteUrl }) },
  { kind: "cloudflare", label: "Cloudflare Workers / Pages (static assets)", location: "folder", capabilities: CLOUDFLARE_CAPABILITIES, open: (c, ctx) => CloudflareAdapter.open({ root: root(c), origin: ctx.siteUrl }) },
  {
    kind: "wordpress", label: "WordPress (REST API)", location: "remote", capabilities: WORDPRESS_CAPABILITIES,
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

/** The capability matrix row of a factory: its declared matrix, or nothing claimed beyond `supports`. */
export function capabilitiesOf(f: AdapterFactory): CapabilityMatrix {
  return f.capabilities ?? undeclaredMatrix(f.supports ?? []);
}

/** Operations a connected site of this kind may be offered (supported or partial). */
export function factorySupports(kind: string): PatchKind[] {
  const f = getAdapterFactory(kind);
  return f ? supportsOf(capabilitiesOf(f)) : [];
}

export interface CapabilityRow { kind: string; label: string; location: "folder" | "remote"; declared: boolean; capabilities: CapabilityMatrix }

/** The capability matrix of every installed adapter (built-in first, then plugins). */
export function adapterCapabilityMatrix(): CapabilityRow[] {
  return listAdapterFactories().map((f) => ({ kind: f.kind, label: f.label, location: f.location, declared: !!f.capabilities, capabilities: capabilitiesOf(f) }));
}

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
