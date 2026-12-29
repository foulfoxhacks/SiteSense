/**
 * Cloudflare Workers and Pages adapter for a local project folder: the static assets a Worker or a
 * Pages project deploys, and their `_headers` and `_redirects` files. The wrangler configuration
 * (wrangler.toml, wrangler.json, wrangler.jsonc) is read, never executed; SiteSense does not run
 * wrangler, deploy, or call the Cloudflare API.
 *
 * The assets folder is `assets.directory` (Workers), `pages_build_output_dir` (Pages) or
 * `site.bucket` (Workers Sites); without a configuration, a public/, dist/ or static/ folder that
 * holds a _headers or _redirects file. Page paths map like Cloudflare's default HTML handling:
 * "/about" → about.html or about/index.html.
 */
import type { Detection, PageState, Plan, SiteAdapter } from "./contract";
import { partial, splitByCapability, supported, supportsOf, type CapabilityMatrix } from "./capabilities";
import { ConfinedFs } from "./fs-safe";
import { htmlPageState } from "./html-edit";
import { attempt, firstExisting, planHtmlPages, planRootFile, readPkg, Staged } from "./source-base";
import { setHeaderLine, setRedirectLine } from "./site-files";
import { staticCandidates, targetFile } from "./static";
import type { PatchOp } from "./ops";

const WORKER_FIRST = "When the Worker script runs before assets (run_worker_first) or a Pages _worker.js exists, its responses can override files and these rules.";
export const CLOUDFLARE_CAPABILITIES: CapabilityMatrix = {
  "set-title": partial(`HTML files in the assets folder (minimal-diff edits). If the folder is build output, the next build overwrites the change. ${WORKER_FIRST}`),
  "set-meta-description": partial("HTML files in the assets folder; same conditions as the title."),
  "set-canonical": partial("HTML files in the assets folder; same conditions as the title."),
  "set-robots-meta": partial("HTML files in the assets folder; same conditions as the title."),
  "add-json-ld": partial("Appended to the <head> of an HTML file in the assets folder; same conditions as the title."),
  "set-image-alt": partial("Images in HTML files in the assets folder; same conditions as the title."),
  "replace-link": partial("Links in HTML files in the assets folder; same conditions as the title."),
  "set-robots-txt": supported("robots.txt in the assets folder."),
  "set-sitemap": supported("sitemap.xml in the assets folder."),
  "set-redirect": supported("A rule in the assets folder's _redirects file (replaced for the same source, else added before any splat rule; at most 2,100 rules)."),
  "set-header": supported("A header in the assets folder's _headers file (\"/a/*\" is native; at most 100 rules)."),
};
export const CLOUDFLARE_SUPPORTS = supportsOf(CLOUDFLARE_CAPABILITIES);

export interface WranglerInfo { file: string | null; name: string | null; main: string | null; assets: string | null; source: string | null; workerFirst: boolean; errors: string[] }

/** Removes // and /* *\/ comments and trailing commas from JSONC, leaving strings untouched. */
export function stripJsonc(t: string): string {
  let out = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (q) { out += c; if (c === "\\") { out += t[++i] ?? ""; } else if (c === '"') q = false; continue; }
    if (c === '"') { q = true; out += c; continue; }
    if (c === "/" && t[i + 1] === "/") { while (i < t.length && t[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && t[i + 1] === "*") { i += 2; while (i < t.length && !(t[i] === "*" && t[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Reads the few wrangler settings SiteSense needs from TOML (sections and string keys only). */
export function readWranglerToml(t: string) {
  const out: Record<string, string | boolean> = {};
  let section = "";
  for (const raw of t.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const sec = /^\[\[?\s*([\w.-]+)\s*\]\]?$/.exec(line);
    if (sec) { section = sec[1]!; continue; }
    const kv = /^([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(true|false))\s*$/.exec(line);
    if (kv) out[section ? `${section}.${kv[1]}` : kv[1]!] = kv[4] !== undefined ? kv[4] === "true" : (kv[2] ?? kv[3] ?? "");
  }
  return out;
}

export async function readWrangler(fs: ConfinedFs): Promise<WranglerInfo> {
  const info: WranglerInfo = { file: null, name: null, main: null, assets: null, source: null, workerFirst: false, errors: [] };
  const file = await firstExisting(fs, ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]);
  if (!file) return info;
  info.file = file;
  const text = (await fs.read(file))!;
  let v: Record<string, unknown> = {};
  if (file.endsWith(".toml")) {
    const t = readWranglerToml(text);
    v = { name: t.name, main: t.main, pages_build_output_dir: t.pages_build_output_dir, assets: { directory: t["assets.directory"], run_worker_first: t["assets.run_worker_first"] }, site: { bucket: t["site.bucket"] } };
  } else {
    try { v = JSON.parse(stripJsonc(text)) as Record<string, unknown>; } catch (e) { info.errors.push(`${file} is not valid JSON: ${(e as Error).message}`); return info; }
  }
  const s = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
  const assets = (v.assets ?? {}) as Record<string, unknown>;
  info.name = s(v.name); info.main = s(v.main);
  info.workerFirst = assets.run_worker_first === true || Array.isArray(assets.run_worker_first);
  const pick: Array<[unknown, string]> = [[assets.directory, "assets.directory"], [v.pages_build_output_dir, "pages_build_output_dir"], [((v.site ?? {}) as Record<string, unknown>).bucket, "site.bucket"]];
  for (const [val, key] of pick) if (s(val)) { info.assets = s(val)!.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""); info.source = `${file} ${key}`; break; }
  return info;
}

export class CloudflareAdapter implements SiteAdapter {
  readonly kind = "cloudflare";
  readonly label = "Cloudflare Workers / Pages (static assets)";
  readonly supports = CLOUDFLARE_SUPPORTS;
  private info: (WranglerInfo & { dir: string | { refuse: string } }) | null = null;
  private constructor(private readonly fs: ConfinedFs, private readonly origin: string) {}
  static async open(c: { root: string; origin: string }) { return new CloudflareAdapter(await ConfinedFs.open(c.root), new URL(c.origin).origin); }
  get root() { return this.fs.root; }

  /** The assets folder, checked to be a real folder inside the project. */
  async assets() {
    if (this.info) return this.info;
    const w = await readWrangler(this.fs);
    let dir: string | { refuse: string };
    if (w.assets !== null) {
      let ok = false;
      try { ok = w.assets !== "" && w.assets !== "." && (await this.fs.isDir(w.assets)); } catch { /* outside the project folder */ }
      dir = ok ? w.assets : { refuse: `The assets folder "${w.assets}" from ${w.source} is not a folder inside the project; SiteSense only edits inside the project folder.` };
    } else {
      let found: string | null = null;
      for (const d of ["public", "dist", "static", "out"]) if ((await this.fs.isDir(d)) && ((await this.fs.exists(`${d}/_headers`)) || (await this.fs.exists(`${d}/_redirects`)))) { found = d; break; }
      dir = found ?? { refuse: w.file ? `${w.file} names no static assets folder (assets.directory, pages_build_output_dir or site.bucket).` : "No wrangler configuration and no folder with _headers or _redirects." };
      if (found) w.source = `${found}/ holds _headers or _redirects`;
    }
    return (this.info = { ...w, dir });
  }

  private async fileFor(path: string): Promise<string | { refuse: string }> {
    const a = await this.assets();
    if (typeof a.dir !== "string") return a.dir;
    for (const c of staticCandidates(path)) if (await this.fs.exists(`${a.dir}/${c}`)) return `${a.dir}/${c}`;
    return { refuse: `No file in ${a.dir}/ for ${path} (looked for ${staticCandidates(path).join(", ")}).` };
  }

  async detect(): Promise<Detection> {
    const a = await this.assets();
    const pkg = await readPkg(this.fs);
    const facts = [a.file ? `wrangler configuration in ${a.file}${a.name ? ` (name ${a.name})` : ""}` : "no wrangler configuration",
      typeof a.dir === "string" ? `static assets in ${a.dir}/ (${a.source})` : a.dir.refuse];
    if (a.main) facts.push(`Worker script ${a.main}`);
    const limits = [...a.errors, "SiteSense does not run wrangler, deploy or call the Cloudflare API: changes go live with your next deploy."];
    if (a.workerFirst || (typeof a.dir === "string" && (await this.fs.exists(`${a.dir}/_worker.js`)))) limits.push(WORKER_FIRST);
    if (typeof a.dir === "string") {
      const ignored = ((await this.fs.read(".gitignore").catch(() => null)) ?? "").split(/\r?\n/).map((l) => l.trim().replace(/^\/|\/$/g, ""));
      if (ignored.includes(a.dir) || (pkg?.scripts.build && ["dist", "out", "build", ".svelte-kit", ".output"].includes(a.dir))) limits.push(`${a.dir}/ looks like build output (${pkg?.scripts.build ? `build script: ${pkg.scripts.build}` : "listed in .gitignore"}); the next build overwrites changes there. Change the sources, or the framework adapter, instead.`);
    }
    const html = typeof a.dir === "string" ? await this.fs.list((r) => /\.html?$/i.test(r), a.dir, 5000) : [];
    if (typeof a.dir === "string") facts.push(`${html.length} HTML files; ${(await this.fs.exists(`${a.dir}/_headers`)) ? "_headers present" : "no _headers"}; ${(await this.fs.exists(`${a.dir}/_redirects`)) ? "_redirects present" : "no _redirects"}`);
    return { ok: typeof a.dir === "string", kind: this.kind, facts, supports: [...CLOUDFLARE_SUPPORTS], limits };
  }

  async readPage(path: string): Promise<PageState | null> {
    const f = await this.fileFor(path);
    if (typeof f !== "string") return null;
    return htmlPageState((await this.fs.read(f))!, path, new URL(path, this.origin).toString(), f);
  }

  async plan(all: PatchOp[]): Promise<Plan> {
    const { allowed: ops, refused } = splitByCapability(all, CLOUDFLARE_CAPABILITIES);
    const notes: string[] = [];
    const st = new Staged(this.fs);
    const a = await this.assets();
    await planHtmlPages(st, ops, (p) => this.fileFor(p), (p) => new URL(p, this.origin).toString(), refused, notes);
    for (const op of ops) {
      if (op.kind === "set-robots-txt" || op.kind === "set-sitemap") {
        await planRootFile(st, op, typeof a.dir === "string" ? `${a.dir}/${op.kind === "set-robots-txt" ? "robots.txt" : "sitemap.xml"}` : a.dir, refused);
      } else if (op.kind === "set-redirect" || op.kind === "set-header") {
        await attempt(op, refused, async () => {
          if (typeof a.dir !== "string") throw new Error(a.dir.refuse);
          const file = `${a.dir}/${op.kind === "set-redirect" ? "_redirects" : "_headers"}`;
          const before = await st.current(file);
          await st.stage(file, op.kind === "set-redirect" ? setRedirectLine(before, op) : setHeaderLine(before, op));
        });
      }
    }
    notes.push("Cloudflare changes go live with the next deploy (wrangler deploy or a Pages build); SiteSense does not deploy.");
    if (a.workerFirst) notes.push(WORKER_FIRST);
    return { adapter: this.kind, ops: all, edits: st.edits(), refused, notes };
  }

  read(target: string) { return this.fs.read(targetFile(target)); }
  write(target: string, value: string | null) { return this.fs.write(targetFile(target), value); }
}
