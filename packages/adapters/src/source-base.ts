/**
 * Shared pieces of the local-folder adapters: a staging area that turns several operations on the
 * same file into one edit, package.json reading, route lookup with refusals for dynamic routes, and
 * planning of plain HTML pages and root files (robots.txt, sitemap.xml) inside one folder.
 */
import { AdapterError, byPath, sitemapXml, type Edit, type Refusal } from "./contract";
import type { ConfinedFs } from "./fs-safe";
import { editHtml, fileTarget } from "./static";
import { dynamicMatch, routeKey } from "./template-edit";
import type { PatchOp } from "./ops";

/** Content changes per file, accumulated over several operations. */
export class Staged {
  private files = new Map<string, { before: string | null; after: string }>();
  constructor(private readonly fs: ConfinedFs) {}
  async current(file: string) { const c = this.files.get(file); return c ? c.after : this.fs.read(file); }
  async stage(file: string, after: string) {
    const c = this.files.get(file);
    const before = c ? c.before : await this.fs.read(file);
    if (before === after) this.files.delete(file); else this.files.set(file, { before, after });
  }
  has(file: string) { return this.files.has(file); }
  edits(): Edit[] { return [...this.files].map(([file, f]) => ({ target: fileTarget(file), label: file, before: f.before, after: f.after })); }
}

export interface Pkg { name?: string; scripts: Record<string, string>; deps: Record<string, string> }

export async function readPkg(fs: ConfinedFs): Promise<Pkg | null> {
  const t = await fs.read("package.json").catch(() => null);
  if (!t) return null;
  try {
    const p = JSON.parse(t) as { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return { name: p.name, scripts: p.scripts ?? {}, deps: { ...(p.devDependencies ?? {}), ...(p.dependencies ?? {}) } };
  } catch { return null; }
}

export async function firstExisting(fs: ConfinedFs, names: string[]) {
  for (const n of names) if (await fs.exists(n)) return n;
  return null;
}
export async function firstDir(fs: ConfinedFs, names: string[]) {
  for (const n of names) if (await fs.isDir(n)) return n;
  return null;
}

export interface Route { path: string; file: string; dynamic: boolean }

/** The route file for a page path, or why there is none SiteSense may edit. */
export function lookupRoute(routes: Route[], path: string, what: string): Route | { refuse: string } {
  const key = routeKey(path);
  if (key === null) return { refuse: "Invalid path." };
  const exact = routes.find((r) => !r.dynamic && r.path === key);
  if (exact) return exact;
  const dyn = routes.find((r) => r.dynamic && dynamicMatch(r.path, key));
  if (dyn) return { refuse: `${path} is served by the dynamic route ${dyn.file}, which renders many URLs; changing it would change all of them. Change it by hand.` };
  return { refuse: `No ${what} found for ${path}.` };
}

/** Plans page operations on plain HTML files (the static adapter's rules) found by `fileFor`. */
export async function planHtmlPages(st: Staged, ops: PatchOp[], fileFor: (path: string) => Promise<string | { refuse: string }>, pageUrl: (path: string) => string, refused: Refusal[], notes: string[]) {
  for (const [path, list] of byPath(ops)) {
    const file = await fileFor(path);
    if (typeof file !== "string") { for (const op of list) refused.push({ op, reason: file.refuse }); continue; }
    let html = (await st.current(file))!;
    for (const op of list) {
      try {
        const r = editHtml(html, op, pageUrl(path));
        if (r.html === html) { refused.push({ op, reason: "Nothing to change: the page already has this value." }); continue; }
        html = r.html;
        notes.push(...r.notes.map((n) => `${file}: ${n}`));
      } catch (e) { refused.push({ op, reason: (e as Error).message }); }
    }
    await st.stage(file, html);
  }
}

/** Plans robots.txt or sitemap.xml as a static file at `file`, or refuses with `refuseWith`. */
export async function planRootFile(st: Staged, op: Extract<PatchOp, { kind: "set-robots-txt" | "set-sitemap" }>, file: string | { refuse: string }, refused: Refusal[]) {
  if (typeof file !== "string") { refused.push({ op, reason: file.refuse }); return; }
  const after = op.kind === "set-robots-txt" ? op.content : sitemapXml(op.urls);
  if ((await st.current(file)) === after) { refused.push({ op, reason: `Nothing to change: ${file} already has this content.` }); return; }
  await st.stage(file, after);
}

/** Runs one planning step for an op, turning an AdapterError into a refusal. */
export async function attempt(op: PatchOp, refused: Refusal[], fn: () => Promise<void> | void) {
  try { await fn(); } catch (e) {
    if (e instanceof AdapterError || e instanceof Error) refused.push({ op, reason: e.message }); else throw e;
  }
}

/** Route path of a file under a pages folder: "index" files map to their folder; "_" names are private. */
export function fileRoute(rel: string, ext: RegExp): { segs: string[] } | null {
  const segs = rel.replace(ext, "").split("/");
  if (segs.some((s) => s.startsWith("_"))) return null;
  if (segs[segs.length - 1] === "index") segs.pop();
  return { segs };
}
