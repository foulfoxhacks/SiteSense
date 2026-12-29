/**
 * Express adapter for a local project folder. The server code is read with the TypeScript parser,
 * never run, to find the folders it serves with `express.static(...)` (or `serve-static`) and the
 * paths its route handlers answer. Only plain HTML files in those folders are changed, with the
 * static adapter's minimal-diff edits; everything rendered by code (route handlers, templates) is
 * refused. Path mapping follows express.static: "/" and "/dir/" → index.html, "/x.html" → x.html,
 * and "/x" → x.html only when the static options list the "html" extension.
 */
import ts from "typescript";
import { posix } from "node:path";
import type { Detection, PageState, Plan, SiteAdapter } from "./contract";
import { NOT_IN_CODE, partial, splitByCapability, supportsOf, unsupported, type CapabilityMatrix } from "./capabilities";
import { ConfinedFs } from "./fs-safe";
import { htmlPageState } from "./html-edit";
import { literalValue, parseSource, unwrap } from "./js-edit";
import { planHtmlPages, planRootFile, readPkg, Staged } from "./source-base";
import { targetFile } from "./static";
import type { PatchOp } from "./ops";

export const EXPRESS_CAPABILITIES: CapabilityMatrix = {
  "set-title": partial("Plain HTML files served by express.static from a folder named with a literal path; pages answered by route handlers or rendered from templates are refused."),
  "set-meta-description": partial("As for the title: static HTML files only."),
  "set-canonical": partial("As for the title: static HTML files only."),
  "set-robots-meta": partial("As for the title: static HTML files only."),
  "add-json-ld": partial("Appended to the <head> of a static HTML file; refused for rendered pages."),
  "set-image-alt": partial("Images in static HTML files; refused for rendered pages."),
  "replace-link": partial("Links in static HTML files; refused for rendered pages."),
  "set-robots-txt": partial("robots.txt in the root-mounted static folder; refused when a route handler answers /robots.txt."),
  "set-sitemap": partial("sitemap.xml in the root-mounted static folder; refused when a route handler answers /sitemap.xml."),
  "set-redirect": unsupported(`Express redirects are code (res.redirect in a handler); ${NOT_IN_CODE}`),
  "set-header": unsupported(`Express headers are set in code (res.set, middleware such as helmet); ${NOT_IN_CODE}`),
};
export const EXPRESS_SUPPORTS = supportsOf(EXPRESS_CAPABILITIES);

const SOURCE = /\.(m?js|cjs|ts|mts|cts)$/;
const SKIP_DIRS = /^(dist|build|coverage|test|tests|__tests__)\//;
const MAX_SOURCES = 200;
const HTTP_METHODS = new Set(["get", "all", "head"]);

export interface StaticMount { mount: string; dir: string; html: boolean; file: string }
export interface ExpressScan { mounts: StaticMount[]; routes: Array<{ path: string; file: string }>; unreadable: string[] }

/** The literal folder of express.static(arg): "public", path.join(__dirname, "public"), resolve(import.meta.dirname, "x"). */
function staticDir(arg: ts.Expression, fileDir: string): string | null {
  const e = unwrap(arg);
  const lit = literalValue(e);
  if (lit && typeof lit.value === "string") return posix.normalize(lit.value);
  if (ts.isCallExpression(e)) {
    const callee = ts.isPropertyAccessExpression(e.expression) ? e.expression.name.text : ts.isIdentifier(e.expression) ? e.expression.text : null;
    if (callee !== "join" && callee !== "resolve") return null;
    const [first, ...rest] = e.arguments;
    const base = first && unwrap(first);
    const isDir = base && ((ts.isIdentifier(base) && base.text === "__dirname") || (ts.isPropertyAccessExpression(base) && base.name.text === "dirname" && ts.isMetaProperty(base.expression)));
    if (!isDir) return null;
    const parts: string[] = [];
    for (const r of rest) { const v = literalValue(r); if (!v || typeof v.value !== "string") return null; parts.push(v.value); }
    return posix.normalize(posix.join(fileDir || ".", ...parts));
  }
  return null;
}

/** Finds static mounts and literal route paths in one source file. */
export function scanExpressSource(file: string, text: string, out: ExpressScan) {
  const sf = parseSource(file, text);
  const fileDir = posix.dirname(file) === "." ? "" : posix.dirname(file);
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const args = n.arguments.map((a) => unwrap(a));
      const isStatic = (a: ts.Expression) => ts.isCallExpression(a) && ((ts.isPropertyAccessExpression(a.expression) && a.expression.name.text === "static") || (ts.isIdentifier(a.expression) && a.expression.text === "serveStatic"));
      if (method === "use") {
        const mountLit = args[0] ? literalValue(args[0]) : undefined;
        const mount = mountLit && typeof mountLit.value === "string" ? mountLit.value : "/";
        for (const a of args.filter(isStatic) as ts.CallExpression[]) {
          const dir = a.arguments[0] ? staticDir(a.arguments[0], fileDir) : null;
          const opts = a.arguments[1] ? literalValue(a.arguments[1])?.value as { extensions?: unknown } | undefined : undefined;
          if (dir === null) out.unreadable.push(`${file}: a static folder whose path is computed`);
          else out.mounts.push({ mount: mount.replace(/\/+$/, "") || "/", dir: dir === "." ? "" : dir.replace(/\/+$/, ""), html: Array.isArray(opts?.extensions) && opts!.extensions.includes("html"), file });
        }
      } else if (HTTP_METHODS.has(method) && args[0]) {
        const p = literalValue(args[0]);
        if (p && typeof p.value === "string" && p.value.startsWith("/")) out.routes.push({ path: p.value, file });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

/** Whether an Express route path (with :params and *) matches a concrete path. */
function routeMatches(pattern: string, path: string) {
  if (pattern === path) return true;
  const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\/:[\w]+\??/g, "/[^/]+").replace(/\*/g, ".*")}/?$`);
  return re.test(path);
}

export class ExpressAdapter implements SiteAdapter {
  readonly kind = "express";
  readonly label = "Express app (static files)";
  readonly supports = EXPRESS_SUPPORTS;
  private scanned: ExpressScan | null = null;
  private constructor(private readonly fs: ConfinedFs, private readonly origin: string) {}
  static async open(c: { root: string; origin: string }) { return new ExpressAdapter(await ConfinedFs.open(c.root), new URL(c.origin).origin); }
  get root() { return this.fs.root; }

  async scan(): Promise<ExpressScan> {
    if (this.scanned) return this.scanned;
    const out: ExpressScan = { mounts: [], routes: [], unreadable: [] };
    const files = (await this.fs.list((r) => SOURCE.test(r) && !SKIP_DIRS.test(r) && !r.endsWith(".d.ts"))).slice(0, MAX_SOURCES);
    for (const f of files) {
      const text = await this.fs.read(f).catch(() => null);
      if (text && /\bstatic\b|serveStatic|\.(get|all|head)\(/.test(text)) scanExpressSource(f, text, out);
    }
    // Only folders inside the project, that exist and are not links.
    const kept: StaticMount[] = [];
    for (const m of out.mounts) {
      if (!m.dir) { out.unreadable.push(`${m.file}: serves the whole project folder, which SiteSense does not edit`); continue; }
      let ok = false;
      try { ok = await this.fs.isDir(m.dir); } catch { /* outside the project folder: refused by the confined file system */ }
      if (ok) kept.push(m); else out.unreadable.push(`${m.file}: static folder ${m.dir} is not a folder inside the project`);
    }
    out.mounts = kept;
    return (this.scanned = out);
  }

  /** The static file serving a page path, or why it cannot be changed. */
  async fileFor(path: string): Promise<string | { refuse: string }> {
    const s = await this.scan();
    let decoded: string;
    try { decoded = decodeURIComponent(path); } catch { return { refuse: "Invalid path." }; }
    const handler = s.routes.find((r) => routeMatches(r.path, decoded));
    for (const m of s.mounts) {
      if (m.mount !== "/" && decoded !== m.mount && !decoded.startsWith(`${m.mount}/`)) continue;
      const rest = (m.mount === "/" ? decoded : decoded.slice(m.mount.length)).replace(/^\/+/, "");
      const cands = rest === "" || rest.endsWith("/") ? [`${rest}index.html`] : /\.html?$/i.test(rest) ? [rest] : [...(m.html ? [`${rest}.html`] : []), `${rest}/index.html`];
      for (const c of cands) {
        const f = m.dir ? `${m.dir}/${c}` : c;
        if (await this.fs.exists(f)) {
          // A handler for the same path may answer first; SiteSense cannot know the order at runtime.
          if (handler) return { refuse: `${path} is also answered by a route handler in ${handler.file}; SiteSense cannot tell which one Express uses. Change it by hand.` };
          return f;
        }
      }
    }
    if (handler) return { refuse: `${path} is rendered by a route handler in ${handler.file}. ${NOT_IN_CODE}` };
    return { refuse: s.mounts.length ? `No static HTML file serves ${path} (looked in ${s.mounts.map((m) => m.dir || ".").join(", ")}).` : "No express.static folder with a literal path was found in the server code." };
  }

  async detect(): Promise<Detection> {
    const pkg = await readPkg(this.fs);
    const version = pkg?.deps.express ?? null;
    const s = await this.scan();
    const facts = [version ? `express ${version} in package.json` : "express is not a dependency in package.json",
      s.mounts.length ? `static folders: ${s.mounts.map((m) => `${m.dir || "."} at ${m.mount} (${m.file})`).join("; ")}` : "no express.static folder with a literal path",
      `${s.routes.length} route handlers with literal paths`];
    const limits = ["Only plain HTML files in static folders can be changed; pages rendered by route handlers or templates are refused.", "Redirects and headers are code in Express and are refused.", ...s.unreadable.map((u) => `Not read: ${u}.`)];
    return { ok: !!version && s.mounts.length > 0, kind: this.kind, facts, supports: [...EXPRESS_SUPPORTS], limits };
  }

  async readPage(path: string): Promise<PageState | null> {
    const f = await this.fileFor(path);
    if (typeof f !== "string") return null;
    return htmlPageState((await this.fs.read(f))!, path, new URL(path, this.origin).toString(), f);
  }

  private async rootFile(name: string): Promise<string | { refuse: string }> {
    const s = await this.scan();
    const h = s.routes.find((r) => routeMatches(r.path, `/${name}`));
    if (h) return { refuse: `/${name} is answered by a route handler in ${h.file}. ${NOT_IN_CODE}` };
    const m = s.mounts.find((x) => x.mount === "/");
    if (!m) return { refuse: `No static folder is mounted at /, so SiteSense cannot place ${name}.` };
    return m.dir ? `${m.dir}/${name}` : name;
  }

  async plan(all: PatchOp[]): Promise<Plan> {
    const { allowed: ops, refused } = splitByCapability(all, EXPRESS_CAPABILITIES);
    const notes: string[] = [];
    const st = new Staged(this.fs);
    await planHtmlPages(st, ops, (p) => this.fileFor(p), (p) => new URL(p, this.origin).toString(), refused, notes);
    for (const op of ops) {
      if (op.kind === "set-robots-txt" || op.kind === "set-sitemap") await planRootFile(st, op, await this.rootFile(op.kind === "set-robots-txt" ? "robots.txt" : "sitemap.xml"), refused);
    }
    notes.push("Express serves static files from disk: the change is live when the files are deployed (no restart needed if the server reads this folder).");
    return { adapter: this.kind, ops: all, edits: st.edits(), refused, notes };
  }

  read(target: string) { return this.fs.read(targetFile(target)); }
  write(target: string, value: string | null) { return this.fs.write(targetFile(target), value); }
}
