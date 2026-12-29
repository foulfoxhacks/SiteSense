/**
 * Nuxt adapter for a local project folder. Source-level; the project is never built or run.
 *
 * Can change:
 * - title, description and robots in a page's top-level `useSeoMeta({ … })` call (or `title` in
 *   `useHead({ … })`), and the canonical link in `useHead({ link: [{ rel: "canonical", href }] })`,
 *   in `<script setup>` of pages/**.vue; plain string values only. A missing call is appended to
 *   <script setup> (both are auto-imported by Nuxt).
 * - alt text and links with literal values in a page's <template>.
 * - public/robots.txt and public/sitemap.xml, unless an SEO module or server route generates them.
 * - redirects and response headers through `routeRules` in nuxt.config.
 * Refuses: dynamic routes, Options API pages, JSON-LD, computed values, anything inside components.
 */
import ts from "typescript";
import { byPath, type Detection, type PageState, type Plan, type SiteAdapter } from "./contract";
import { NOT_IN_CODE, partial, splitByCapability, supportsOf, unsupported, type CapabilityMatrix } from "./capabilities";
import { ConfinedFs } from "./fs-safe";
import { appendElement, configObject, getProp, jsLiteral, jsString, literalValue, parseSource, propName, quoteOf, refuse, setProp, strOf, syntaxErrors, unwrap } from "./js-edit";
import { attempt, fileRoute, firstDir, firstExisting, lookupRoute, planRootFile, readPkg, Staged, type Route } from "./source-base";
import { targetFile } from "./static";
import { editFragment, fragmentState, routeFromSegments } from "./template-edit";
import type { PatchOp } from "./ops";

export const NUXT_CAPABILITIES: CapabilityMatrix = {
  "set-title": partial("`title` in a page's top-level useSeoMeta() or useHead() call in <script setup> (a useSeoMeta call is added when there is none). Refused for computed values, Options API pages and dynamic routes."),
  "set-meta-description": partial("`description` in useSeoMeta(), or a { name: \"description\", content } entry in useHead({ meta }); refused when computed."),
  "set-canonical": partial("A { rel: \"canonical\", href } entry in useHead({ link }) (added when missing); refused when computed."),
  "set-robots-meta": partial("`robots` as a plain string in useSeoMeta(); refused when computed."),
  "add-json-ld": unsupported(`Structured data in Nuxt is set with useHead({ script }) or useSchemaOrg() in code; ${NOT_IN_CODE}`),
  "set-image-alt": partial("<img> elements with a literal src in a page's <template>; bound alt text (:alt) and components (<NuxtImg>) are refused."),
  "replace-link": partial("<a> elements with a literal href in a page's <template>; <NuxtLink> components are not changed."),
  "set-robots-txt": partial("public/robots.txt; refused when an SEO module (@nuxtjs/robots, @nuxtjs/seo) or a server route generates it."),
  "set-sitemap": partial("public/sitemap.xml; refused when @nuxtjs/sitemap, @nuxtjs/seo or a server route generates it."),
  "set-redirect": partial("routeRules[path].redirect in nuxt.config when the configuration is a plain object; applies to server and most host presets, not to `nuxt generate` on a plain static host."),
  "set-header": partial("routeRules[path].headers in nuxt.config (\"/a/*\" becomes \"/a/**\"); same conditions as redirects."),
};
export const NUXT_SUPPORTS = supportsOf(NUXT_CAPABILITIES);
const CONFIG_FILES = ["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs"];
const ROBOTS_MODULES = ["@nuxtjs/robots", "nuxt-simple-robots", "@nuxtjs/seo"];
const SITEMAP_MODULES = ["@nuxtjs/sitemap", "nuxt-simple-sitemap", "@nuxtjs/seo"];

interface ScriptSetup { start: number; end: number; content: string; ts: boolean }

/** The content of <script setup> in a .vue file; null when absent; refuses an Options API page. */
export function scriptSetup(text: string): ScriptSetup | null {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let plain = false;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    if (/\bsetup\b/.test(m[1]!)) { const start = m.index + m[0].indexOf(">") + 1; return { start, end: start + m[2]!.length, content: m[2]!, ts: /lang=["']tsx?["']/.test(m[1]!) }; }
    plain = true;
  }
  if (plain) refuse("The page uses a plain <script> (Options API) without <script setup>; SiteSense does not rewrite components. Change it by hand.");
  return null;
}

/** The single object literal argument of a top-level call such as useSeoMeta({...}). */
function topCall(sf: ts.SourceFile, name: string): ts.ObjectLiteralExpression | null {
  const found: ts.CallExpression[] = [];
  for (const s of sf.statements) {
    let e: ts.Expression | undefined = ts.isExpressionStatement(s) ? s.expression : undefined;
    if (e && ts.isAwaitExpression(e)) e = e.expression;
    if (e && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === name) found.push(e);
  }
  if (!found.length) return null;
  if (found.length > 1) refuse(`The page calls ${name}() more than once; change it by hand.`);
  const arg = found[0]!.arguments[0] ? unwrap(found[0]!.arguments[0]!) : null;
  if (found[0]!.arguments.length !== 1 || !arg || !ts.isObjectLiteralExpression(arg)) refuse(`The page's ${name}() argument is not an object literal (it is computed); change it by hand.`);
  return arg as ts.ObjectLiteralExpression;
}

/** An array entry ({ rel: "canonical" } or { name: "description" }) of useHead({ link | meta }). */
function headEntry(obj: ts.ObjectLiteralExpression, list: "link" | "meta", key: string, value: string): { arr: ts.ArrayLiteralExpression | null; entry: ts.ObjectLiteralExpression | null } {
  const p = obj.properties.find((x) => propName(x) === list);
  if (!p) return { arr: null, entry: null };
  const init = ts.isPropertyAssignment(p) ? unwrap(p.initializer) : null;
  if (!init || !ts.isArrayLiteralExpression(init)) refuse(`useHead({ ${list} }) is not an array literal; change it by hand.`);
  const entries = (init as ts.ArrayLiteralExpression).elements.map((e) => unwrap(e as ts.Expression)).filter((e): e is ts.ObjectLiteralExpression => {
    if (!ts.isObjectLiteralExpression(e)) refuse(`useHead({ ${list} }) has an entry that is not an object literal; change it by hand.`);
    const v = getProp(e as ts.ObjectLiteralExpression, [key]);
    return !!v && "value" in v && v.value === value;
  });
  if (entries.length > 1) refuse(`useHead({ ${list} }) has ${entries.length} ${value} entries; change it by hand.`);
  return { arr: init as ts.ArrayLiteralExpression, entry: entries[0] ?? null };
}

const strProp = (value: string, text: string, sf: ts.SourceFile, q: string) => ({
  lit: (e?: ts.Expression) => jsString(value, e ? quoteOf(text, e, sf) : q),
  opts: (label: string) => ({ label, replaceable: (e: ts.Expression) => strOf(e) !== null, same: (e: ts.Expression) => strOf(e) === value }),
});

/** Edits a page's <script setup> for one head op. Returns the new script content. */
export function editNuxtScript(file: string, content: string, op: Extract<PatchOp, { kind: "set-title" | "set-meta-description" | "set-canonical" | "set-robots-meta" }>, isTs: boolean): string {
  const name = `${file}.${isTs ? "ts" : "js"}`;
  const sf = parseSource(name, content);
  const q = quoteOf(content);
  const seo = topCall(sf, "useSeoMeta");
  const head = topCall(sf, "useHead");
  const append = (call: string) => `${content.replace(/\s*$/, "")}\n${call}\n`;
  const value = op.kind === "set-canonical" ? op.href : op.value;
  const s = strProp(value, content, sf, q);
  if (op.kind === "set-canonical") {
    if (!head) return append(`useHead({ link: [${jsLiteral({ rel: "canonical", href: value }, q)}] });`);
    const { arr, entry } = headEntry(head, "link", "rel", "canonical");
    if (entry) return setProp(content, sf, entry, ["href"], s.lit, s.opts("useHead canonical href"));
    if (arr) return appendElement(content, sf, arr, jsLiteral({ rel: "canonical", href: value }, q));
    return setProp(content, sf, head, ["link"], `[${jsLiteral({ rel: "canonical", href: value }, q)}]`, { label: "useHead link" });
  }
  const key = op.kind === "set-title" ? "title" : op.kind === "set-meta-description" ? "description" : "robots";
  if (seo && getProp(seo, [key]) !== undefined) return setProp(content, sf, seo, [key], s.lit, s.opts(`useSeoMeta ${key}`));
  if (head && key === "title" && getProp(head, ["title"]) !== undefined) return setProp(content, sf, head, ["title"], s.lit, s.opts("useHead title"));
  if (head && key === "description") {
    const { entry } = headEntry(head, "meta", "name", "description");
    if (entry) return setProp(content, sf, entry, ["content"], s.lit, s.opts("useHead description content"));
  }
  if (seo) return setProp(content, sf, seo, [key], s.lit, s.opts(`useSeoMeta ${key}`));
  return append(`useSeoMeta({ ${key}: ${jsString(value, q)} });`);
}

/** Plain values a page sets in useSeoMeta/useHead. */
function readNuxtScript(file: string, setup: ScriptSetup) {
  const sf = parseSource(`${file}.${setup.ts ? "ts" : "js"}`, setup.content);
  const r = { title: null as string | null, description: null as string | null, canonical: null as string | null, robots: null as string | null, dynamic: [] as string[] };
  let seo: ts.ObjectLiteralExpression | null = null, head: ts.ObjectLiteralExpression | null = null;
  try { seo = topCall(sf, "useSeoMeta"); head = topCall(sf, "useHead"); } catch { r.dynamic.push("head (computed)"); return r; }
  const take = (k: "title" | "description" | "robots", o: ts.ObjectLiteralExpression | null) => {
    const v = o ? getProp(o, [k]) : undefined;
    if (v === undefined || r[k] !== null) return;
    if ("value" in v && typeof v.value === "string") r[k] = v.value; else r.dynamic.push(k);
  };
  take("title", seo); take("title", head); take("description", seo); take("robots", seo);
  if (head) {
    try {
      const c = headEntry(head, "link", "rel", "canonical").entry;
      const v = c ? getProp(c, ["href"]) : undefined;
      if (v && "value" in v && typeof v.value === "string") r.canonical = v.value; else if (v) r.dynamic.push("canonical");
      const d = headEntry(head, "meta", "name", "description").entry;
      const dv = d ? getProp(d, ["content"]) : undefined;
      if (r.description === null && dv && "value" in dv && typeof dv.value === "string") r.description = dv.value;
    } catch { r.dynamic.push("useHead entries"); }
  }
  return r;
}

/** The outer <template> of a .vue file as offsets of its content. */
function templateBlock(text: string) {
  const open = /<template(\s[^>]*)?>/i.exec(text);
  const close = text.lastIndexOf("</template>");
  if (!open || close < open.index) return null;
  return { innerStart: open.index + open[0].length, innerEnd: close };
}

/** "/a/*" → "/a/**" (Nuxt route rule syntax). */
export const nuxtSource = (s: string) => (s.endsWith("/*") ? `${s}*` : s);

export class NuxtAdapter implements SiteAdapter {
  readonly kind = "nuxt";
  readonly label = "Nuxt project";
  readonly supports = NUXT_SUPPORTS;
  private routes: Route[] | null = null;
  private constructor(private readonly fs: ConfinedFs) {}
  static async open(c: { root: string }) { return new NuxtAdapter(await ConfinedFs.open(c.root)); }
  get root() { return this.fs.root; }

  private pagesDir() { return firstDir(this.fs, ["app/pages", "pages", "src/pages"]); }

  async listRoutes(): Promise<Route[]> {
    if (this.routes) return this.routes;
    const out: Route[] = [];
    const dir = await this.pagesDir();
    if (dir) {
      for (const f of await this.fs.list((r) => r.endsWith(".vue"), dir)) {
        const fr = fileRoute(f.slice(dir.length + 1), /\.vue$/);
        if (fr) out.push({ file: f, ...routeFromSegments(fr.segs) });
      }
    }
    return (this.routes = out);
  }

  async detect(): Promise<Detection> {
    const pkg = await readPkg(this.fs);
    const version = pkg?.deps.nuxt ?? null;
    const config = await firstExisting(this.fs, CONFIG_FILES);
    const dir = await this.pagesDir();
    const routes = await this.listRoutes();
    const facts = [version ? `nuxt ${version} in package.json` : "nuxt is not a dependency in package.json", config ? `configuration in ${config}` : "no nuxt.config file",
      dir ? `${routes.length} pages in ${dir}/ (${routes.filter((r) => r.dynamic).length} dynamic)` : "no pages folder"];
    const limits = ["Head values computed in code (refs, computed, i18n), JSON-LD and components such as <NuxtImg> and <NuxtLink> are refused.", "Changes go live only after the project is rebuilt and deployed; SiteSense does not build or deploy."];
    const mods = [...ROBOTS_MODULES, ...SITEMAP_MODULES].filter((m) => pkg?.deps[m]);
    if (mods.length) limits.push(`${[...new Set(mods)].join(", ")} generate robots.txt or the sitemap; those files cannot be replaced.`);
    return { ok: !!version && routes.length > 0, kind: this.kind, facts, supports: [...NUXT_SUPPORTS], limits };
  }

  async readPage(path: string): Promise<PageState | null> {
    const r = lookupRoute(await this.listRoutes(), path, "Nuxt page");
    if ("refuse" in r) return null;
    const text = (await this.fs.read(r.file))!;
    const state: PageState = { path, source: r.file, title: null, description: null, canonical: null, robots: null, jsonLdTypes: [], images: [], links: [], dynamic: [] };
    try {
      const setup = scriptSetup(text);
      if (setup) Object.assign(state, readNuxtScript(r.file, setup));
      const t = templateBlock(text);
      if (t) Object.assign(state, fragmentState(text.slice(t.innerStart, t.innerEnd)));
    } catch { state.dynamic.push("component (could not be read safely)"); }
    return state;
  }

  private async autoImportsOff() {
    const f = await firstExisting(this.fs, CONFIG_FILES);
    return !!f && /autoImport\s*:\s*false/.test((await this.fs.read(f)) ?? "");
  }

  async plan(all: PatchOp[]): Promise<Plan> {
    const { allowed: ops, refused } = splitByCapability(all, NUXT_CAPABILITIES);
    const notes: string[] = [];
    const st = new Staged(this.fs);
    for (const [path, list] of byPath(ops)) {
      const r = lookupRoute(await this.listRoutes(), path, "Nuxt page");
      if ("refuse" in r) { for (const op of list) refused.push({ op, reason: r.refuse }); continue; }
      for (const op of list) {
        await attempt(op, refused, async () => {
          const text = (await st.current(r.file))!;
          let next: string;
          if (op.kind === "set-image-alt" || op.kind === "replace-link") {
            const t = templateBlock(text);
            if (!t) throw new Error(`${r.file} has no <template>.`);
            const e = editFragment(text.slice(t.innerStart, t.innerEnd), op, `https://sitesense.invalid${path}`, true);
            next = text.slice(0, t.innerStart) + e.html + text.slice(t.innerEnd);
            notes.push(...e.notes.map((n) => `${r.file}: ${n}`));
          } else if (op.kind === "set-title" || op.kind === "set-meta-description" || op.kind === "set-canonical" || op.kind === "set-robots-meta") {
            const setup = scriptSetup(text);
            if (setup) {
              const content = editNuxtScript(r.file, setup.content, op, setup.ts);
              if (content.length > setup.content.length && !/use(SeoMeta|Head)\(/.test(setup.content) && (await this.autoImportsOff())) throw new Error("nuxt.config turns auto-imports off, so a new useSeoMeta()/useHead() call would need an import; change it by hand.");
              if (syntaxErrors(`${r.file}.${setup.ts ? "ts" : "js"}`, content)) throw new Error(`The edited <script setup> of ${r.file} would not parse.`);
              next = text.slice(0, setup.start) + content + text.slice(setup.end);
            } else {
              if (await this.autoImportsOff()) throw new Error("nuxt.config turns auto-imports off, so a new useSeoMeta()/useHead() call would need an import; change it by hand.");
              const content = editNuxtScript(r.file, "\n", op, false);
              next = `<script setup>${content}</script>\n\n${text}`;
              notes.push(`${r.file}: adds a <script setup> block.`);
            }
          } else throw new Error(`${op.kind} is not a page change.`);
          if (next === text) throw new Error("Nothing to change: the page already has this value.");
          await st.stage(r.file, next);
        });
      }
    }
    const pkg = await readPkg(this.fs);
    for (const op of ops) {
      if (op.kind === "set-robots-txt" || op.kind === "set-sitemap") {
        const robots = op.kind === "set-robots-txt";
        const name = robots ? "robots.txt" : "sitemap.xml";
        const mod = (robots ? ROBOTS_MODULES : SITEMAP_MODULES).find((m) => pkg?.deps[m]);
        const route = await firstExisting(this.fs, ["ts", "js"].flatMap((e) => [`server/routes/${name}.${e}`, `server/routes/${name}.get.${e}`]));
        await planRootFile(st, op, mod ? { refuse: `${name} is generated by the ${mod} module; configure it there.` } : route ? { refuse: `${name} is generated by ${route}; SiteSense does not rewrite code. Change it by hand.` } : `public/${name}`, refused);
      } else if (op.kind === "set-redirect" || op.kind === "set-header") {
        await attempt(op, refused, async () => {
          const file = await firstExisting(this.fs, CONFIG_FILES);
          if (!file) throw new Error("The project has no nuxt.config file; add routeRules by hand.");
          const text = (await st.current(file))!;
          const sf = parseSource(file, text);
          const cfg = configObject(sf, ["defineNuxtConfig"]);
          if ("refuse" in cfg) throw new Error(`${file}: ${cfg.refuse}`);
          const q = quoteOf(text);
          let next: string;
          if (op.kind === "set-redirect") {
            const value = { to: op.to, statusCode: op.status };
            next = setProp(text, sf, cfg.obj, ["routeRules", op.from, "redirect"], jsLiteral(value, q), {
              label: `${file} routeRules["${op.from}"].redirect`,
              same: (e) => JSON.stringify(literalValue(e)?.value) === JSON.stringify(value),
            });
          } else {
            const src = nuxtSource(op.source);
            next = setProp(text, sf, cfg.obj, ["routeRules", src, "headers", op.name], (e) => jsString(op.value, e ? quoteOf(text, e, sf) : q), {
              label: `${file} routeRules["${src}"].headers["${op.name}"]`, replaceable: (e) => strOf(e) !== null, same: (e) => strOf(e) === op.value,
            });
          }
          if (syntaxErrors(file, next)) throw new Error(`The edited ${file} would not parse.`);
          await st.stage(file, next);
        });
      }
    }
    notes.push("Nuxt changes go live after the project is rebuilt and deployed.");
    return { adapter: this.kind, ops: all, edits: st.edits(), refused, notes };
  }

  read(target: string) { return this.fs.read(targetFile(target)); }
  write(target: string, value: string | null) { this.routes = null; return this.fs.write(targetFile(target), value); }
}
