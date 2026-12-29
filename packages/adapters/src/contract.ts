/**
 * The SiteAdapter contract. An adapter knows one kind of site (a static HTML directory, a Next.js
 * project, a WordPress site) and can:
 *   detect   - say whether the target is that kind of site and what it can change there;
 *   readPage - read the current SEO state of one page;
 *   plan     - turn typed patch operations into exact edits (target, before, after), refusing what
 *              it cannot do safely and saying why;
 *   read / write - read or replace the content of one edit target (a file, or a field of a post).
 *
 * Applying and rolling back are generic (below): every edit carries the content it expects to find,
 * and nothing is written unless every target still holds exactly that content.
 */
import { createHash } from "node:crypto";
import type { PatchKind, PatchOp } from "./ops";

export interface Edit {
  /** Adapter-specific address, e.g. "file:about/index.html" or "wp:pages/12#meta._yoast_wpseo_metadesc". */
  target: string;
  /** Human-readable name of the target. */
  label: string;
  /** Content expected before the change; null when the target does not exist yet (a new file). */
  before: string | null;
  /** Content after the change; null removes the target (only used when rolling back a new file). */
  after: string | null;
}

export interface Refusal { op: PatchOp; reason: string }

export interface Plan {
  adapter: string;
  ops: PatchOp[];
  edits: Edit[];
  refused: Refusal[];
  /** Plain notes about side effects, e.g. "removed a second <title> element". */
  notes: string[];
}

export interface Detection {
  ok: boolean;
  kind: string;
  /** What was found, in plain words. */
  facts: string[];
  /** What the adapter can change on this site. */
  supports: PatchKind[];
  /** What it cannot change here and why. */
  limits: string[];
}

export interface PageState {
  path: string;
  /** Where the state was read from (a file name or a WordPress post). */
  source: string;
  title: string | null;
  description: string | null;
  canonical: string | null;
  robots: string | null;
  jsonLdTypes: string[];
  images: Array<{ src: string; alt: string | null }>;
  links: string[];
  /** Values the adapter could not read as plain text (computed in code). */
  dynamic: string[];
}

export interface SiteAdapter {
  readonly kind: string;
  readonly label: string;
  /** Patch kinds this adapter can ever perform (detect() narrows it for one site). */
  readonly supports: readonly PatchKind[];
  detect(): Promise<Detection>;
  readPage(path: string): Promise<PageState | null>;
  plan(ops: PatchOp[]): Promise<Plan>;
  read(target: string): Promise<string | null>;
  write(target: string, value: string | null): Promise<void>;
  /**
   * Optional (Phase E3). false when writing the snapshot content back does not undo a change on the
   * live site (for example a target that is deployed by a build SiteSense does not run). Remediation
   * then never rolls back automatically: a failed verification marks the change failed, with its
   * evidence, for a person to undo. Omitted means true: every built-in adapter can roll back.
   */
  readonly canRollback?: boolean;
}

export class AdapterError extends Error {
  constructor(message: string, readonly code: "refused" | "conflict" | "not-found" | "unsafe" | "io" | "auth" | "remote" = "refused") { super(message); }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const contentHash = (s: string | null) => (s === null ? "absent" : sha(s));

/** JSON with object keys sorted, so a value hashes the same after a database round trip (jsonb reorders keys). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Fingerprint of exactly what is approved: the adapter, the site, the operations and every edit with
 * its full before and after content. Any change to any of them gives a different fingerprint.
 */
export function planFingerprint(p: { adapter: string; site: string; ops: PatchOp[]; edits: Edit[] }) {
  return sha(canonicalJson(["sitesense-remediation/1", p.adapter, p.site, p.ops, p.edits.map((e) => [e.target, e.before, e.after])]));
}

/** Targets whose current content is not what the plan expects. */
export async function conflicts(adapter: SiteAdapter, edits: Edit[], side: "before" | "after" = "before") {
  const out: Array<{ target: string; label: string }> = [];
  for (const e of edits) if ((await adapter.read(e.target)) !== e[side]) out.push({ target: e.target, label: e.label });
  return out;
}

export class ApplyError extends AdapterError {
  constructor(message: string, code: AdapterError["code"], readonly written: number, readonly reverted: boolean) { super(message, code); }
}

/**
 * Applies edits all-or-nothing: checks that every target holds `before`, writes each `after`, and if a
 * write fails, writes back `before` to the targets already changed. `beforeEach` runs before every
 * write (cancellation and fault injection use it).
 */
export async function applyEdits(adapter: SiteAdapter, edits: Edit[], opts: { beforeEach?: (i: number) => void | Promise<void> } = {}) {
  const bad = await conflicts(adapter, edits, "before");
  if (bad.length) throw new ApplyError(`The site changed since this plan was made (${bad.map((b) => b.label).join(", ")}); nothing was written.`, "conflict", 0, true);
  const done: Edit[] = [];
  try {
    for (let i = 0; i < edits.length; i++) {
      await opts.beforeEach?.(i);
      await adapter.write(edits[i]!.target, edits[i]!.after);
      done.push(edits[i]!);
    }
  } catch (e) {
    let reverted = true;
    for (const d of [...done].reverse()) {
      try { await adapter.write(d.target, d.before); } catch { reverted = false; }
    }
    if (reverted) reverted = (await conflicts(adapter, done, "before")).length === 0;
    throw new ApplyError(`Writing failed after ${done.length} of ${edits.length} changes: ${(e as Error).message}. ${reverted ? "The changes already made were reverted." : "Reverting failed; check the site."}`, e instanceof AdapterError ? e.code : "io", done.length, reverted);
  }
}

/** The inverse edits: applying them restores every target's `before`. */
export const inverse = (edits: Edit[]): Edit[] => [...edits].reverse().map((e) => ({ ...e, before: e.after, after: e.before }));

/** Edits whose target does not now hold the planned `after` content. */
export const readBack = (adapter: SiteAdapter, edits: Edit[]) => conflicts(adapter, edits, "after");

/** Groups ops by page path, keeping order. */
export function byPath(ops: PatchOp[]) {
  const m = new Map<string, PatchOp[]>();
  for (const op of ops) if ("path" in op) m.set(op.path, [...(m.get(op.path) ?? []), op]);
  return m;
}

/** A sitemap.xml for the given absolute URLs (sitemaps.org protocol 0.9). */
export function sitemapXml(urls: string[]) {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${esc(u)}</loc></url>`).join("\n")}\n</urlset>\n`;
}
