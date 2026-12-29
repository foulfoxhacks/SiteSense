/**
 * Astro adapter for a local project folder. Source-level and conservative; the project is never
 * built or run.
 *
 * Can change:
 * - title, description, canonical and robots in a page's own <head> (src/pages/**.astro), with the
 *   minimal-diff HTML edits; values computed in `{…}` expressions are refused.
 * - title and description passed as plain string props to a layout component (`<Layout title="…">`)
 *   when the page imports that layout from a local .astro file that renders `<title>{title}</title>`
 *   (and `content={description}` for the description).
 * - alt text and links with literal values in a page's template.
 * - public/robots.txt and public/sitemap.xml, unless an endpoint or @astrojs/sitemap generates them.
 * - redirects in astro.config (`redirects: { "/old": { status, destination } }`).
 * Refuses: Markdown/MDX pages, dynamic routes, JSON-LD (it needs an expression), headers (Astro has
 * no headers setting), anything computed in code.
 */
import { byPath, type Detection, type PageState, type Plan, type SiteAdapter } from "./contract";
import { NOT_IN_CODE, partial, splitByCapability, supportsOf, unsupported, type CapabilityMatrix } from "./capabilities";
import { ConfinedFs } from "./fs-safe";
import { escAttr } from "./html-edit";
import { configObject, jsLiteral, literalValue, parseSource, quoteOf, setProp, syntaxErrors } from "./js-edit";
import { attempt, fileRoute, firstExisting, lookupRoute, planRootFile, readPkg, Staged, type Route } from "./source-base";
import { targetFile } from "./static";
import { checkTemplateValue, editFragment, editHeadInner, findBlock, fragmentState, headState, maskExpressions, routeFromSegments } from "./template-edit";
import type { PatchOp } from "./ops";

export const ASTRO_CAPABILITIES: CapabilityMatrix = {
  "set-title": partial("A <title> in the page's own <head>, or a plain-string title prop on a local layout component that renders <title>{title}</title>. Refused for computed titles, Markdown pages and dynamic routes."),
  "set-meta-description": partial("The description meta tag in the page's own <head>, or a plain-string description prop on a layout that renders content={description}."),
  "set-canonical": partial("The canonical link in the page's own <head>; layout props other than title and description are refused."),
  "set-robots-meta": partial("The robots meta tag in the page's own <head>; layout props other than title and description are refused."),
  "add-json-ld": unsupported(`A JSON-LD script in an Astro template needs an expression (set:html); ${NOT_IN_CODE}`),
  "set-image-alt": partial("<img> elements with a literal src in a page's template; <Image> components and computed alt text are refused."),
  "replace-link": partial("<a> elements with a literal href in a page's template; links inside components are not reachable."),
  "set-robots-txt": partial("public/robots.txt; refused when an endpoint (src/pages/robots.txt.ts) generates it."),
  "set-sitemap": partial("public/sitemap.xml; refused when @astrojs/sitemap or an endpoint generates the sitemap."),
  "set-redirect": partial("`redirects` in astro.config when the configuration is a plain object. In static output Astro writes a meta-refresh page; the status code applies only with a server adapter."),
  "set-header": unsupported("Astro has no response-header setting; set headers on the host (for example a Cloudflare _headers file)."),
};
export const ASTRO_SUPPORTS = supportsOf(ASTRO_CAPABILITIES);
const CONFIG_FILES = ["astro.config.mjs", "astro.config.ts", "astro.config.js", "astro.config.mts", "astro.config.cjs"];

/** Splits an .astro file into front matter (with fences) and template. */
export function splitAstro(text: string) {
  const m = /^(\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$))/.exec(text);
  return m ? { front: m[1]!, template: text.slice(m[1]!.length) } : { front: "", template: text };
}

/** The first component start tag in a template (e.g. <Layout …>), with its offsets in the template. */
function firstComponent(template: string) {
  const masked = maskExpressions(template).text;
  const re = /<([A-Z][\w.]*)\b/g;
  const m = re.exec(masked);
  if (!m) return null;
  let i = m.index + m[0].length, q: string | null = null;
  for (; i < masked.length; i++) {
    const c = masked[i]!;
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === ">") break;
  }
  return { name: m[1]!, start: m.index, end: i + 1, tag: masked.slice(m.index, i + 1) };
}

export class AstroAdapter implements SiteAdapter {
  readonly kind = "astro";
  readonly label = "Astro project";
  readonly supports = ASTRO_SUPPORTS;
  private routes: Route[] | null = null;
  private constructor(private readonly fs: ConfinedFs) {}
  static async open(c: { root: string }) { return new AstroAdapter(await ConfinedFs.open(c.root)); }
  get root() { return this.fs.root; }

  async listRoutes(): Promise<Route[]> {
    if (this.routes) return this.routes;
    const out: Route[] = [];
    if (await this.fs.isDir("src/pages")) {
      for (const f of await this.fs.list((r) => /\.(astro|md|mdx|html)$/.test(r), "src/pages")) {
        const fr = fileRoute(f.slice("src/pages/".length), /\.(astro|md|mdx|html)$/);
        if (!fr) continue;
        out.push({ file: f, ...routeFromSegments(fr.segs) });
      }
    }
    return (this.routes = out);
  }

  private async route(path: string) {
    const r = lookupRoute(await this.listRoutes(), path, "Astro page");
    if ("refuse" in r) return r;
    if (!r.file.endsWith(".astro")) return { refuse: `${path} is ${r.file}, a Markdown or HTML page; SiteSense edits .astro pages only. Change its front matter by hand.` };
    return r;
  }

  async detect(): Promise<Detection> {
    const pkg = await readPkg(this.fs);
    const version = pkg?.deps.astro ?? null;
    const config = await firstExisting(this.fs, CONFIG_FILES);
    const routes = await this.listRoutes();
    const facts = [version ? `astro ${version} in package.json` : "astro is not a dependency in package.json", config ? `configuration in ${config}` : "no astro.config file",
      `${routes.length} pages in src/pages (${routes.filter((r) => r.dynamic).length} dynamic, ${routes.filter((r) => !r.file.endsWith(".astro")).length} Markdown/HTML)`];
    const limits = ["JSON-LD, <Image> components and anything computed in expressions are refused.", "Changes go live only after the project is rebuilt and deployed; SiteSense does not build or deploy."];
    if (pkg?.deps["@astrojs/sitemap"]) limits.push("@astrojs/sitemap generates the sitemap at build time; sitemap.xml cannot be replaced.");
    return { ok: !!version && routes.length > 0, kind: this.kind, facts, supports: [...ASTRO_SUPPORTS], limits };
  }

  /** Layout imported by the page for a component name, when it is a local .astro file. */
  private async layoutFor(file: string, front: string, name: string): Promise<{ file: string; text: string } | null> {
    const m = new RegExp(`import\\s+${name.replace(/\./g, "\\.")}\\s+from\\s+["']([^"']+\\.astro)["']`).exec(front);
    if (!m || !m[1]!.startsWith(".")) return null;
    const dir = file.split("/").slice(0, -1);
    for (const seg of m[1]!.split("/")) { if (seg === "..") dir.pop(); else if (seg !== ".") dir.push(seg); }
    const rel = dir.join("/");
    const text = await this.fs.read(rel).catch(() => null);
    return text === null ? null : { file: rel, text };
  }

  /** Sets a title or description prop on the page's layout component. */
  private async setLayoutProp(file: string, text: string, op: Extract<PatchOp, { kind: "set-title" | "set-meta-description" }>): Promise<string> {
    const { front, template } = splitAstro(text);
    const prop = op.kind === "set-title" ? "title" : "description";
    const c = firstComponent(template);
    if (!c) throw new Error(`${file} has no <head> of its own and no layout component; SiteSense cannot tell where its ${prop} is set.`);
    const layout = await this.layoutFor(file, front, c.name);
    if (!layout) throw new Error(`${file} uses <${c.name}>, which is not imported from a local .astro file; SiteSense cannot confirm it renders the ${prop}.`);
    const renders = prop === "title" ? /<title>\s*\{\s*title\s*\}\s*<\/title>/.test(layout.text) : /<meta\b(?=[^>]*name=["']description["'])(?=[^>]*content=\{\s*description\s*\})[^>]*>/.test(layout.text);
    if (!renders) throw new Error(`${layout.file} does not render the ${prop} prop as ${prop === "title" ? "<title>{title}</title>" : 'a description meta tag (content={description})'}; change it by hand.`);
    const attr = new RegExp(`\\s${prop}\\s*=\\s*("([^"]*)"|'([^']*)'|\\uE000\\uE001*)`).exec(c.tag);
    const lit = `${prop}="${escAttr(op.value)}"`;
    // The masked tag and the original have the same offsets; the edit is made on the original.
    const orig = template.slice(c.start, c.end);
    let tag: string;
    if (attr) {
      if (attr[1]!.startsWith("\uE000")) throw new Error(`The ${prop} passed to <${c.name}> is computed in an expression; change it by hand.`);
      const cur = (attr[2] ?? attr[3] ?? "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      if (cur === op.value) throw new Error("Nothing to change: the page already has this value.");
      tag = orig.slice(0, attr.index + 1) + lit + orig.slice(attr.index + attr[0].length);
    } else {
      const end = orig.endsWith("/>") ? orig.length - 2 : orig.length - 1;
      tag = `${orig.slice(0, end).replace(/\s*$/, "")} ${lit}${orig.slice(end).startsWith("/") ? " " : ""}${orig.slice(end)}`;
    }
    return front + template.slice(0, c.start) + tag + template.slice(c.end);
  }

  async readPage(path: string): Promise<PageState | null> {
    const r = await this.route(path);
    if ("refuse" in r) return null;
    const text = (await this.fs.read(r.file))!;
    const { front, template } = splitAstro(text);
    const head = findBlock(template, "head");
    const state: PageState = { path, source: r.file, title: null, description: null, canonical: null, robots: null, jsonLdTypes: [], images: [], links: [], dynamic: [] };
    try {
      Object.assign(state, fragmentState(template));
      if (head) Object.assign(state, headState(template.slice(head.innerStart, head.innerEnd), path, r.file));
      else {
        const c = firstComponent(template);
        const read = (p: string) => { const m = c ? new RegExp(`\\s${p}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(template.slice(c.start, c.end)) : null; return m ? (m[2] ?? m[3] ?? null) : null; };
        if (c && (await this.layoutFor(r.file, front, c.name))) { state.title = read("title"); state.description = read("description"); }
        state.dynamic.push("head (rendered by a layout component)");
      }
    } catch { state.dynamic.push("template (could not be read safely)"); }
    return state;
  }

  async plan(all: PatchOp[]): Promise<Plan> {
    const { allowed: ops, refused } = splitByCapability(all, ASTRO_CAPABILITIES);
    const notes: string[] = [];
    const st = new Staged(this.fs);
    for (const [path, list] of byPath(ops)) {
      const r = await this.route(path);
      if ("refuse" in r) { for (const op of list) refused.push({ op, reason: r.refuse }); continue; }
      for (const op of list) {
        await attempt(op, refused, async () => {
          checkTemplateValue(op, true);
          const text = (await st.current(r.file))!;
          const { front, template } = splitAstro(text);
          let next: string;
          if (op.kind === "set-image-alt" || op.kind === "replace-link") {
            const e = editFragment(template, op, `https://sitesense.invalid${path}`);
            next = front + e.html;
            notes.push(...e.notes.map((n) => `${r.file}: ${n}`));
          } else {
            const head = findBlock(template, "head");
            if (head) {
              const e = editHeadInner(template.slice(head.innerStart, head.innerEnd), op);
              next = front + template.slice(0, head.innerStart) + e.html + template.slice(head.innerEnd);
              notes.push(...e.notes.map((n) => `${r.file}: ${n}`));
            } else if (op.kind === "set-title" || op.kind === "set-meta-description") {
              next = await this.setLayoutProp(r.file, text, op);
            } else throw new Error(`${r.file} has no <head> of its own; its ${op.kind === "set-canonical" ? "canonical link" : "robots meta tag"} is set by a layout component. Change it by hand.`);
          }
          if (next === text) throw new Error("Nothing to change: the page already has this value.");
          if (front && syntaxErrors(`${r.file}.ts`, front.replace(/^\uFEFF?\s*---\r?\n/, "").replace(/\r?\n---[^\S\r\n]*(\r?\n)?$/, ""))) throw new Error(`${r.file}: the front matter would not parse.`);
          await st.stage(r.file, next);
        });
      }
    }
    for (const op of ops) {
      if (op.kind === "set-robots-txt" || op.kind === "set-sitemap") {
        const robots = op.kind === "set-robots-txt";
        const endpoint = await firstExisting(this.fs, (robots ? ["robots.txt.ts", "robots.txt.js"] : ["sitemap.xml.ts", "sitemap.xml.js"]).map((f) => `src/pages/${f}`));
        const pkg = await readPkg(this.fs);
        const file = endpoint ? { refuse: `${robots ? "robots.txt" : "sitemap.xml"} is generated by the endpoint ${endpoint}; SiteSense does not rewrite code. Change it by hand.` }
          : !robots && pkg?.deps["@astrojs/sitemap"] ? { refuse: "The sitemap is generated by @astrojs/sitemap at build time; a public/sitemap.xml would compete with it. Configure the integration instead." }
          : `public/${robots ? "robots.txt" : "sitemap.xml"}`;
        await planRootFile(st, op, file, refused);
      } else if (op.kind === "set-redirect") {
        await attempt(op, refused, async () => {
          const file = await firstExisting(this.fs, CONFIG_FILES);
          if (!file) throw new Error("The project has no astro.config file; add one with a redirects setting by hand.");
          const text = (await st.current(file))!;
          const sf = parseSource(file, text);
          const cfg = configObject(sf, ["defineConfig"]);
          if ("refuse" in cfg) throw new Error(`${file}: ${cfg.refuse}`);
          const value = { status: op.status, destination: op.to };
          const next = setProp(text, sf, cfg.obj, ["redirects", op.from], jsLiteral(value, quoteOf(text)), {
            label: `${file} redirects["${op.from}"]`,
            same: (e) => { const v = literalValue(e)?.value; return (v === op.to && op.status === 301) || JSON.stringify(v) === JSON.stringify(value); },
          });
          if (syntaxErrors(file, next)) throw new Error(`The edited ${file} would not parse.`);
          await st.stage(file, next);
          notes.push(`${file}: in static output Astro serves the redirect as a page with a meta refresh; the ${op.status} status applies only with a server adapter.`);
        });
      }
    }
    notes.push("Astro changes go live after the project is rebuilt and deployed.");
    return { adapter: this.kind, ops: all, edits: st.edits(), refused, notes };
  }

  read(target: string) { return this.fs.read(targetFile(target)); }
  write(target: string, value: string | null) { this.routes = null; return this.fs.write(targetFile(target), value); }
}
