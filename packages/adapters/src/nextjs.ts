/**
 * Next.js adapter for a local project folder. Deliberately conservative: it edits only what can be
 * changed without understanding the project's code, and never runs it.
 *
 * Can change (App Router):
 * - title, description, robots (plain text) and alternates.canonical in a page's static
 *   `export const metadata = { ... }` object, or in the object a `generateMetadata` function returns
 *   when it has exactly one `return { ... }`; only values that are plain string literals (or absent)
 *   are changed, and `title: { absolute: "..." }` is edited in place. A page with no metadata (not
 *   a client component) gets an `export const metadata` appended.
 * - robots.txt and sitemap.xml: static files (app/robots.txt, app/sitemap.xml, else public/), or
 *   app/robots.ts and app/sitemap.ts when their default export returns a literal object or array.
 * - redirects and response headers in next.config.{ts,mjs,js,cjs}, when `redirects()`/`headers()`
 *   return an array literal (or are absent) and the configuration is a plain object.
 * Refuses, with the reason: computed values, spreads, client components, dynamic routes, Pages Router
 * pages, anything inside JSX (alt text, links, JSON-LD), robots/sitemap code that computes its result,
 * and configurations with basePath, i18n or static export.
 * Source files are parsed with the TypeScript compiler; edits replace only the characters of one
 * literal, insert one property or append one array element.
 */
import ts from "typescript";
import { AdapterError, byPath, sitemapXml, type Detection, type Edit, type PageState, type Plan, type SiteAdapter } from "./contract";
import { NOT_IN_CODE, partial, splitByCapability, supportsOf, unsupported, type CapabilityMatrix } from "./capabilities";
import { ConfinedFs } from "./fs-safe";
import {
  appendElement, configObject, defaultExportFunction, getProp, insertProp, isExported, jsLiteral, jsPretty, jsString, literalValue, parseSource, propName, quoteOf,
  refuse, setProp, singleReturn, splice, strOf, syntaxErrors, unwrap,
} from "./js-edit";
import { fileTarget, targetFile } from "./static";
import { parseRobotsTxt, robotsToNext } from "./site-files";
import type { PatchOp } from "./ops";

export { jsString } from "./js-edit";

export const NEXT_CAPABILITIES: CapabilityMatrix = {
  "set-title": partial("App Router pages: a plain string (or title.absolute) in `export const metadata` or in the single object `generateMetadata` returns; appended when the page has no metadata. Refused for computed values, client components, dynamic routes and Pages Router pages."),
  "set-meta-description": partial("As for the title: plain `description` strings in static metadata or a single returned generateMetadata object."),
  "set-canonical": partial("`alternates.canonical` as a plain string in page metadata; refused when alternates is computed."),
  "set-robots-meta": partial("`robots` as a plain string in page metadata; robots objects ({ index, follow }) are refused."),
  "add-json-ld": unsupported(`JSON-LD is rendered by components (JSX). ${NOT_IN_CODE}`),
  "set-image-alt": unsupported(`Images are in components (JSX). ${NOT_IN_CODE}`),
  "replace-link": unsupported(`Links are in components (JSX). ${NOT_IN_CODE}`),
  "set-robots-txt": partial("A static robots.txt (app/ or public/), or app/robots.ts when it returns a literal object; refused when robots.ts computes its result or the file uses directives a robots object cannot express."),
  "set-sitemap": partial("A static sitemap.xml (app/ or public/), or app/sitemap.ts when it returns a literal array of { url } objects; refused when the list is computed (for example from a CMS)."),
  "set-redirect": partial("`redirects()` in next.config when it returns an array literal (or is absent); refused with basePath, i18n, `output: \"export\"` or a computed configuration."),
  "set-header": partial("`headers()` in next.config when it returns an array literal (or is absent); \"/a/*\" becomes \"/a/:path*\". Same refusals as redirects."),
};
export const NEXT_SUPPORTS = supportsOf(NEXT_CAPABILITIES);

const PAGE_RE = /(^|\/)page\.(tsx|ts|jsx|js)$/;
const SOURCE_EXT = ["tsx", "ts", "jsx", "js"];
const CONFIG_FILES = ["next.config.ts", "next.config.mjs", "next.config.js", "next.config.cjs"];

function isClientComponent(sf: ts.SourceFile) {
  for (const s of sf.statements) {
    if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)) { if (s.expression.text === "use client") return true; continue; }
    break;
  }
  return false;
}

/** The generateMetadata function of a page, "reexport" when it comes from another module, null when absent. */
function generateMetadataFn(sf: ts.SourceFile): ts.SignatureDeclaration | "reexport" | null {
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && isExported(s) && s.name?.text === "generateMetadata") return s;
    if (ts.isVariableStatement(s) && isExported(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === "generateMetadata") {
          const init = d.initializer ? unwrap(d.initializer) : null;
          return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : "reexport";
        }
      }
    }
    if (ts.isExportDeclaration(s) && !!s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.some((e) => e.name.text === "generateMetadata")) return "reexport";
  }
  return null;
}

/** The object literal of `export const metadata = {...}`; null when the file exports no metadata. */
function metadataObject(sf: ts.SourceFile): ts.ObjectLiteralExpression | null {
  for (const s of sf.statements) {
    if (ts.isVariableStatement(s) && isExported(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === "metadata") {
          const init = d.initializer ? unwrap(d.initializer) : null;
          if (!init || !ts.isObjectLiteralExpression(init)) refuse("The page's metadata is not a plain object literal; change it by hand.");
          return init;
        }
      }
    }
    if (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.some((e) => e.name.text === "metadata")) refuse("The page re-exports metadata from another module; change it there by hand.");
  }
  return null;
}

/** Where a page's metadata lives: a static object, the single object generateMetadata returns, or nowhere yet. */
function metadataTarget(file: string, sf: ts.SourceFile): { obj: ts.ObjectLiteralExpression; via: "metadata" | "generateMetadata" } | null {
  const gm = generateMetadataFn(sf);
  if (gm === "reexport") refuse(`${file} re-exports generateMetadata from another module; change it there by hand.`);
  if (gm) {
    const ret = singleReturn(gm);
    if (!ret || !ts.isObjectLiteralExpression(ret)) refuse(`${file} computes its metadata in generateMetadata (more than one return, or not an object literal); SiteSense does not rewrite code. Change it by hand.`);
    return { obj: ret, via: "generateMetadata" };
  }
  const obj = metadataObject(sf);
  return obj ? { obj, via: "metadata" } : null;
}

/** title → title.absolute when the page uses a title object with an absolute value. */
function titleKeys(obj: ts.ObjectLiteralExpression, keys: string[]): string[] {
  if (keys.length !== 1 || keys[0] !== "title") return keys;
  const p = obj.properties.find((x) => propName(x) === "title");
  if (!p || !ts.isPropertyAssignment(p)) return keys;
  const init = unwrap(p.initializer);
  if (!ts.isObjectLiteralExpression(init)) return keys;
  if (init.properties.some((x) => propName(x) === "absolute")) return ["title", "absolute"];
  refuse("metadata.title is not a plain text value (an object with default/template, used by child pages); change it by hand.");
}

/**
 * Sets a string value at `keys` (e.g. ["title"] or ["alternates", "canonical"]) in the page's
 * metadata, or appends a metadata export. Throws AdapterError("refused") whenever it is not safe.
 */
export function setMetadataString(file: string, text: string, keys: string[], value: string): string {
  const sf = parseSource(file, text);
  if (isClientComponent(sf)) refuse(`${file} is a client component ("use client"), which cannot export metadata. Set it in a server component or layout by hand.`);
  const q0 = quoteOf(text);
  const t = metadataTarget(file, sf);
  if (!t) {
    const nl = text.endsWith("\n") ? "" : "\n";
    return `${text}${nl}\nexport const metadata = { ${keys.length === 1 ? `${keys[0]}: ${jsString(value, q0)}` : `${keys[0]}: { ${keys[1]}: ${jsString(value, q0)} }`} };\n`;
  }
  const k = titleKeys(t.obj, keys);
  return setProp(text, sf, t.obj, k, (e) => jsString(value, e ? quoteOf(text, e, sf) : q0), {
    label: `${t.via === "metadata" ? "metadata" : "The object generateMetadata returns"}: ${k.join(".")}`,
    replaceable: (e) => strOf(e) !== null,
    same: (e) => strOf(e) === value,
  });
}

export interface MetadataRead { title: string | null; description: string | null; canonical: string | null; robots: string | null; dynamic: string[]; found: boolean }

/** Reads plain string values from a file's metadata. Computed values are listed in `dynamic`. */
export function readMetadata(file: string, text: string): MetadataRead {
  const sf = parseSource(file, text);
  const r: MetadataRead = { title: null, description: null, canonical: null, robots: null, dynamic: [], found: false };
  let t: ReturnType<typeof metadataTarget>;
  try { t = metadataTarget(file, sf); } catch { return { ...r, dynamic: ["all metadata"], found: true }; }
  if (!t) return r;
  const pick = (name: "title" | "description" | "robots" | "canonical", keys: string[]) => {
    const v = getProp(t!.obj, keys);
    if (v === undefined) return;
    if ("dynamic" in v || typeof v.value !== "string") r.dynamic.push(name); else r[name] = v.value;
  };
  let tk = ["title"];
  try { tk = titleKeys(t.obj, ["title"]); } catch { r.dynamic.push("title"); }
  if (!r.dynamic.includes("title")) pick("title", tk);
  pick("description", ["description"]); pick("robots", ["robots"]); pick("canonical", ["alternates", "canonical"]);
  return { ...r, found: true };
}

/** Replaces the literal object app/robots.ts returns with the given robots.txt content. */
export function editRobotsTs(file: string, text: string, content: string): string {
  const sf = parseSource(file, text);
  const fn = defaultExportFunction(sf);
  const ret = fn ? singleReturn(fn) : null;
  if (!ret || !ts.isObjectLiteralExpression(ret)) refuse(`robots.txt is generated by ${file}, which does not return one object literal; SiteSense does not rewrite code. Change it by hand.`);
  const cur = literalValue(ret);
  if (!cur) refuse(`robots.txt is generated by ${file}, which computes part of its result (for example from an environment variable); SiteSense will not replace computed values. Change it by hand.`);
  const next = robotsToNext(parseRobotsTxt(content));
  if (JSON.stringify(cur.value) === JSON.stringify(next)) refuse(`Nothing to change: ${file} already returns these rules.`);
  const lineStart = text.lastIndexOf("\n", ret.getStart(sf) - 1) + 1;
  const indent = /^\s*/.exec(text.slice(lineStart))![0];
  return splice(text, ret.getStart(sf), ret.getEnd(), jsPretty(next, quoteOf(text), "  ", indent.length / 2));
}

/** Replaces the array app/sitemap.ts returns: kept URLs keep their entry text, new ones get { url }. */
export function editSitemapTs(file: string, text: string, urls: string[]): string {
  const sf = parseSource(file, text);
  const fn = defaultExportFunction(sf);
  const ret = fn ? singleReturn(fn) : null;
  if (!ret || !ts.isArrayLiteralExpression(ret)) refuse(`sitemap.xml is generated by ${file}, which does not return one array literal (the list is computed); change it by hand.`);
  const byUrl = new Map<string, string>();
  for (const el of ret.elements) {
    const e = unwrap(el as ts.Expression);
    const url = ts.isObjectLiteralExpression(e) ? getProp(e, ["url"]) : undefined;
    if (!url || "dynamic" in url || typeof url.value !== "string") refuse(`sitemap.xml is generated by ${file}, which has an entry whose url is not a plain string; change it by hand.`);
    byUrl.set((url as { value: string }).value, text.slice(el.getStart(sf), el.getEnd()));
  }
  const q = quoteOf(text);
  const current = [...byUrl.keys()];
  if (current.length === urls.length && current.every((u, i) => u === urls[i])) refuse(`Nothing to change: ${file} already lists these URLs.`);
  const lineStart = text.lastIndexOf("\n", ret.getStart(sf) - 1) + 1;
  const indent = /^\s*/.exec(text.slice(lineStart))![0];
  const items = urls.map((u) => byUrl.get(u) ?? `{ url: ${jsString(u, q)} }`);
  return splice(text, ret.getStart(sf), ret.getEnd(), `[\n${items.map((i) => `${indent}  ${i}`).join(",\n")},\n${indent}]`);
}

/** "/a/*" → "/a/:path*" (Next.js path-to-regexp syntax). */
export const nextSource = (s: string) => (s.endsWith("/*") ? `${s.slice(0, -1)}:path*` : s);

/** The array a config method (`async redirects() { return [...] }`) returns; null when the method is absent. */
function configArray(obj: ts.ObjectLiteralExpression, name: string): ts.ArrayLiteralExpression | null {
  const props = obj.properties.filter((p) => propName(p) === name);
  if (props.length > 1) refuse(`next.config sets ${name} more than once; change it by hand.`);
  const p = props[0];
  if (!p) return null;
  let fn: ts.SignatureDeclaration | null = null;
  if (ts.isMethodDeclaration(p)) fn = p;
  else if (ts.isPropertyAssignment(p)) { const i = unwrap(p.initializer); if (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) fn = i; }
  const ret = fn ? singleReturn(fn) : null;
  if (!ret || !ts.isArrayLiteralExpression(ret)) refuse(`next.config ${name}() does not return one array literal (it is computed); change it by hand.`);
  return ret;
}

const isConditional = (e: ts.ObjectLiteralExpression) => e.properties.some((p) => ["has", "missing", "basePath", "locale"].includes(propName(p) ?? ""));

/** Adds or changes a redirect or a header in a next.config file. */
export function editNextConfig(file: string, text: string, op: Extract<PatchOp, { kind: "set-redirect" | "set-header" }>): { text: string; notes: string[] } {
  const sf = parseSource(file, text);
  const cfg = configObject(sf, []);
  if ("refuse" in cfg) refuse(`${file}: ${cfg.refuse}`);
  const { obj } = cfg;
  if (obj.properties.some((p) => ts.isSpreadAssignment(p))) refuse(`${file} spreads another object into the configuration, which may set ${op.kind === "set-redirect" ? "redirects" : "headers"}; change it by hand.`);
  for (const k of ["basePath", "i18n"]) if (obj.properties.some((p) => propName(p) === k)) refuse(`${file} sets ${k}, which changes how redirect and header paths match; change it by hand.`);
  const out = getProp(obj, ["output"]);
  if (out && "value" in out && out.value === "export") refuse(`${file} uses output: "export" (a static export), where redirects and headers do not apply. Configure them on the host instead.`);
  const notes = cfg.wrappedBy ? [`${file}: the configuration is passed to ${cfg.wrappedBy}(), which could change ${op.kind === "set-redirect" ? "redirects" : "headers"}; check the built site.`] : [];
  const q = quoteOf(text);
  const name = op.kind === "set-redirect" ? "redirects" : "headers";
  const arr = configArray(obj, name);
  const source = op.kind === "set-redirect" ? op.from : nextSource(op.source);
  const entry = op.kind === "set-redirect"
    ? jsLiteral({ source, destination: op.to, statusCode: op.status }, q)
    : jsLiteral({ source, headers: [{ key: op.name, value: op.value }] }, q);
  if (!arr) return { text: insertProp(text, sf, obj, `async ${name}() { return [${entry}]; }`), notes };
  const same = arr.elements.map((e) => unwrap(e as ts.Expression)).filter((e): e is ts.ObjectLiteralExpression => {
    if (!ts.isObjectLiteralExpression(e)) refuse(`next.config ${name}() has an entry that is not an object literal; change it by hand.`);
    const s = getProp(e as ts.ObjectLiteralExpression, ["source"]);
    if (!s || "dynamic" in s) refuse(`next.config ${name}() has an entry whose source is computed; change it by hand.`);
    return (s as { value: unknown }).value === source && !isConditional(e as ts.ObjectLiteralExpression);
  });
  if (same.length > 1) refuse(`next.config ${name}() has ${same.length} entries for ${source}; change them by hand.`);
  const el = same[0];
  if (!el) return { text: appendElement(text, sf, arr, entry), notes };
  if (op.kind === "set-redirect") {
    const cur = literalValue(el);
    if (!cur) refuse(`The redirect for ${source} in next.config is computed; change it by hand.`);
    const v = cur!.value as Record<string, unknown>;
    if (v.destination === op.to && (v.statusCode === op.status || (v.permanent === true && op.status === 308) || (v.permanent === false && op.status === 307))) refuse(`Nothing to change: next.config already redirects ${source} to ${op.to}.`);
    return { text: splice(text, el.getStart(sf), el.getEnd(), entry), notes };
  }
  const hp = el.properties.find((p) => propName(p) === "headers");
  const harr = hp && ts.isPropertyAssignment(hp) ? unwrap(hp.initializer) : null;
  if (!harr || !ts.isArrayLiteralExpression(harr)) refuse(`The headers for ${source} in next.config are not an array literal; change them by hand.`);
  const hs = (harr as ts.ArrayLiteralExpression).elements.map((e) => unwrap(e as ts.Expression)).filter((e): e is ts.ObjectLiteralExpression => {
    const k = ts.isObjectLiteralExpression(e) ? getProp(e, ["key"]) : undefined;
    if (!k || "dynamic" in k) refuse(`A header for ${source} in next.config is computed; change it by hand.`);
    return String((k as { value: unknown }).value).toLowerCase() === op.name.toLowerCase();
  });
  if (hs.length > 1) refuse(`next.config sets ${op.name} ${hs.length} times for ${source}; change it by hand.`);
  if (hs[0]) return { text: setProp(text, sf, hs[0], ["value"], (e) => jsString(op.value, e ? quoteOf(text, e, sf) : q), { label: `next.config header ${op.name} for ${source}`, replaceable: (e) => strOf(e) !== null, same: (e) => strOf(e) === op.value }), notes };
  return { text: appendElement(text, sf, harr as ts.ArrayLiteralExpression, jsLiteral({ key: op.name, value: op.value }, q)), notes };
}

interface Route { path: string; file: string; dynamic: boolean }

export class NextJsAdapter implements SiteAdapter {
  readonly kind = "nextjs";
  readonly label = "Next.js project";
  readonly supports = NEXT_SUPPORTS;
  private routes: Route[] | null = null;
  private constructor(private readonly fs: ConfinedFs) {}

  static async open(c: { root: string }) { return new NextJsAdapter(await ConfinedFs.open(c.root)); }
  get root() { return this.fs.root; }

  private async appDir() {
    for (const d of ["app", "src/app"]) if (await this.fs.isDir(d)) return d;
    return null;
  }
  private async pagesDir() {
    for (const d of ["pages", "src/pages"]) if (await this.fs.isDir(d)) return d;
    return null;
  }
  private async firstExisting(base: string, names: string[]) {
    for (const n of names) if (await this.fs.exists(base ? `${base}/${n}` : n)) return base ? `${base}/${n}` : n;
    return null;
  }

  async listRoutes(): Promise<Route[]> {
    if (this.routes) return this.routes;
    const app = await this.appDir();
    const out: Route[] = [];
    if (app) {
      for (const f of await this.fs.list((r) => PAGE_RE.test(r), app)) {
        const segs = f.slice(app.length + 1).split("/").slice(0, -1);
        if (segs.some((s) => s.startsWith("_") || s.startsWith("@"))) continue;
        const visible = segs.filter((s) => !/^\(.*\)$/.test(s));
        out.push({ path: `/${visible.join("/")}`, file: f, dynamic: visible.some((s) => s.includes("[")) });
      }
    }
    this.routes = out;
    return out;
  }

  private async routeFor(path: string): Promise<Route | { refuse: string }> {
    const p = (path.length > 1 ? path.replace(/\/+$/, "") : path) || "/";
    let decoded: string;
    try { decoded = decodeURIComponent(p); } catch { return { refuse: "Invalid path." }; }
    const routes = await this.listRoutes();
    const exact = routes.find((r) => !r.dynamic && r.path === decoded);
    if (exact) return exact;
    const segs = decoded.split("/").filter(Boolean);
    const dyn = routes.find((r) => {
      if (!r.dynamic) return false;
      const rs = r.path.split("/").filter(Boolean);
      if (rs.some((s) => s.startsWith("[..."))) return rs.slice(0, rs.findIndex((s) => s.startsWith("[..."))).every((s, i) => s.startsWith("[") || s === segs[i]);
      return rs.length === segs.length && rs.every((s, i) => s.startsWith("[") || s === segs[i]);
    });
    if (dyn) return { refuse: `${path} is served by the dynamic route ${dyn.file}, which renders many URLs; changing its metadata would change all of them. Change it by hand.` };
    const pages = await this.pagesDir();
    if (pages) {
      const base = decoded === "/" ? "index" : decoded.slice(1);
      if (await this.firstExisting(pages, SOURCE_EXT.flatMap((e) => [`${base}.${e}`, `${base}/index.${e}`]))) return { refuse: `${path} is a Pages Router page; its title is set with next/head inside the component. SiteSense does not rewrite components.` };
    }
    return { refuse: `No App Router page found for ${path}.` };
  }

  async detect(): Promise<Detection> {
    const pkgText = await this.fs.read("package.json").catch(() => null);
    let version: string | null = null;
    try {
      const pkg = JSON.parse(pkgText ?? "{}") as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      version = pkg.dependencies?.next ?? pkg.devDependencies?.next ?? null;
    } catch { /* not JSON */ }
    const app = await this.appDir();
    const pages = await this.pagesDir();
    const routes = await this.listRoutes();
    const facts = [version ? `next ${version} in package.json` : "next is not a dependency in package.json"];
    if (app) facts.push(`App Router in ${app}/ with ${routes.length} pages (${routes.filter((r) => r.dynamic).length} dynamic)`);
    if (pages) facts.push(`Pages Router in ${pages}/`);
    const config = await this.firstExisting("", CONFIG_FILES);
    facts.push(config ? `configuration in ${config}` : "no next.config file (one is created for redirects or headers)");
    const limits = [
      "Alt text, links and JSON-LD live in components (JSX); SiteSense does not rewrite components.",
      "Computed metadata (generateMetadata with several returns, variables, templates), client components and dynamic routes are refused.",
      "Changes go live only after the project is rebuilt and deployed; SiteSense does not build or deploy.",
    ];
    for (const kind of ["robots", "sitemap"] as const) {
      const f = await this.siteFile(kind);
      if (typeof f === "string" || !("code" in f)) continue;
      const text = (await this.fs.read(f.code))!;
      try {
        if (kind === "robots") editRobotsTs(f.code, text, "User-agent: SiteSenseProbe\nDisallow: /\n");
        else editSitemapTs(f.code, text, ["https://sitesense.invalid/probe"]);
        facts.push(`${f.code} returns a literal ${kind === "robots" ? "object" : "array"} (SiteSense can replace it)`);
      } catch (e) { limits.push(`${(e as Error).message.replace(/ Change it by hand\.$/, "")} It cannot be replaced.`); }
    }
    if (pages && !app) limits.push("Only the Pages Router is used: page metadata cannot be changed.");
    return { ok: !!version && (!!app || !!pages), kind: this.kind, facts, supports: [...NEXT_SUPPORTS], limits };
  }

  async readPage(path: string): Promise<PageState | null> {
    const r = await this.routeFor(path);
    if ("refuse" in r) return null;
    const app = (await this.appDir())!;
    const page = readMetadata(r.file, (await this.fs.read(r.file))!);
    const state: PageState = { path, source: r.file, title: page.title, description: page.description, canonical: page.canonical, robots: page.robots, jsonLdTypes: [], images: [], links: [], dynamic: [...page.dynamic, "images, links and JSON-LD (in components)"] };
    // Inherit from layouts, nearest first, for values the page does not set.
    const dirs = r.file.split("/").slice(0, -1);
    while (dirs.length >= app.split("/").length) {
      const layout = await this.firstExisting(dirs.join("/"), SOURCE_EXT.map((e) => `layout.${e}`));
      if (layout) {
        const l = readMetadata(layout, (await this.fs.read(layout))!);
        state.title ??= l.title; state.description ??= l.description; state.canonical ??= l.canonical; state.robots ??= l.robots;
      }
      dirs.pop();
    }
    return state;
  }

  /** The file holding robots.txt or sitemap.xml: a static file, a code file (robots.ts/sitemap.ts), or a refusal. */
  private async siteFile(kind: "robots" | "sitemap"): Promise<string | { code: string }> {
    const app = await this.appDir();
    const name = kind === "robots" ? "robots.txt" : "sitemap.xml";
    if (app) {
      if (await this.fs.exists(`${app}/${name}`)) return `${app}/${name}`;
      const code = await this.firstExisting(app, SOURCE_EXT.map((e) => `${kind}.${e}`));
      if (code) return { code };
    }
    return `public/${name}`;
  }

  async plan(all: PatchOp[]): Promise<Plan> {
    const { allowed: ops, refused } = splitByCapability(all, NEXT_CAPABILITIES);
    const notes: string[] = [];
    const files = new Map<string, { before: string | null; after: string }>();
    const current = async (f: string) => { const c = files.get(f); return c ? c.after : await this.fs.read(f); };
    const stage = async (f: string, after: string) => { const c = files.get(f); files.set(f, { before: c ? c.before : await this.fs.read(f), after }); };
    for (const [path, list] of byPath(ops)) {
      const r = await this.routeFor(path);
      if ("refuse" in r) { for (const op of list) refused.push({ op, reason: r.refuse }); continue; }
      const before = (await current(r.file))!;
      let text = before;
      const done: PatchOp[] = [];
      for (const op of list) {
        const keys = op.kind === "set-title" ? ["title"] : op.kind === "set-meta-description" ? ["description"] : op.kind === "set-canonical" ? ["alternates", "canonical"] : op.kind === "set-robots-meta" ? ["robots"] : null;
        if (!keys) { refused.push({ op, reason: `This lives in the page's components (JSX). ${NOT_IN_CODE} Change it by hand.` }); continue; }
        const value = op.kind === "set-canonical" ? op.href : (op as { value: string }).value;
        try {
          const next = setMetadataString(r.file, text, keys, value);
          if (!readMetadata(r.file, next).found) throw new AdapterError("The edited file could not be read back.", "refused");
          text = next;
          done.push(op);
        } catch (e) { refused.push({ op, reason: (e as Error).message }); }
      }
      if (text !== before) {
        if (syntaxErrors(r.file, text)) { for (const op of done) refused.push({ op, reason: "The edited file would not parse; nothing planned for it." }); continue; }
        await stage(r.file, text);
        if (!/export const metadata|generateMetadata/.test(before)) notes.push(`${r.file}: adds an export const metadata to the page.`);
      }
    }
    for (const op of ops) {
      try {
        if (op.kind === "set-robots-txt" || op.kind === "set-sitemap") {
          const f = await this.siteFile(op.kind === "set-robots-txt" ? "robots" : "sitemap");
          if (typeof f === "string") {
            const after = op.kind === "set-robots-txt" ? op.content : sitemapXml(op.urls);
            if ((await current(f)) === after) refuse(`Nothing to change: ${f} already has this content.`);
            await stage(f, after);
          } else {
            const text = (await current(f.code))!;
            const after = op.kind === "set-robots-txt" ? editRobotsTs(f.code, text, op.content) : editSitemapTs(f.code, text, op.urls);
            if (syntaxErrors(f.code, after)) refuse(`The edited ${f.code} would not parse.`);
            await stage(f.code, after);
            notes.push(op.kind === "set-robots-txt"
              ? `${f.code}: rules are written as a robots object; comments are dropped and Allow lines come before Disallow lines in each group.`
              : `${f.code}: entries for URLs already listed are kept as they are; new URLs get { url } only.`);
          }
        } else if (op.kind === "set-redirect" || op.kind === "set-header") {
          const existing = await this.firstExisting("", CONFIG_FILES);
          const file = existing ?? "next.config.mjs";
          const text = (await current(file)) ?? "/** Created by SiteSense for redirects and headers. */\nexport default {};\n";
          const r = editNextConfig(file, text, op);
          if (syntaxErrors(file, r.text)) refuse(`The edited ${file} would not parse.`);
          await stage(file, r.text);
          notes.push(...r.notes);
          if (!existing && !notes.some((n) => n.startsWith(`${file}: created`))) notes.push(`${file}: created (the project had no next.config).`);
        }
      } catch (e) { refused.push({ op, reason: (e as Error).message }); }
    }
    const edits: Edit[] = [...files].map(([file, f]) => ({ target: fileTarget(file), label: file, before: f.before, after: f.after }));
    notes.push("Next.js changes go live after the project is rebuilt and deployed.");
    return { adapter: this.kind, ops: all, edits, refused, notes };
  }

  read(target: string) { return this.fs.read(targetFile(target)); }
  write(target: string, value: string | null) { this.routes = null; return this.fs.write(targetFile(target), value); }
}
