/**
 * SvelteKit adapter for a local project folder. Source-level; the project is never built or run.
 *
 * Can change:
 * - title, description, canonical and robots inside a page's `<svelte:head>` (src/routes/**\/+page.svelte),
 *   adding the block when the page has none; values computed in `{…}` expressions are refused.
 * - alt text and links with literal values in a page's markup.
 * - static/robots.txt and static/sitemap.xml, unless a +server endpoint generates them.
 * Refuses: dynamic routes, JSON-LD (it needs {@html}), redirects and headers (SvelteKit sets them in
 * code: hooks, load functions and endpoints), anything computed in code.
 */
import { byPath, type Detection, type PageState, type Plan, type SiteAdapter } from "./contract";
import { NOT_IN_CODE, partial, splitByCapability, supportsOf, unsupported, type CapabilityMatrix } from "./capabilities";
import { ConfinedFs } from "./fs-safe";
import { attempt, firstExisting, lookupRoute, planRootFile, readPkg, Staged, type Route } from "./source-base";
import { targetFile } from "./static";
import { checkTemplateValue, codeRanges, editFragment, editHeadInner, findBlock, fragmentState, headState, routeFromSegments } from "./template-edit";
import type { PatchOp } from "./ops";

const IN_CODE = "SvelteKit sets redirects and response headers in code (hooks, load functions, endpoints) or on the host; SiteSense does not rewrite code.";
export const SVELTEKIT_CAPABILITIES: CapabilityMatrix = {
  "set-title": partial("The <title> inside the page's <svelte:head> (the block is added when missing). Refused when the title is computed ({…}) or the route is dynamic."),
  "set-meta-description": partial("The description meta tag inside <svelte:head>; refused when computed."),
  "set-canonical": partial("The canonical link inside <svelte:head>; refused when computed."),
  "set-robots-meta": partial("The robots meta tag inside <svelte:head>; refused when computed."),
  "add-json-ld": unsupported(`A JSON-LD script in Svelte markup needs {@html …}; ${NOT_IN_CODE}`),
  "set-image-alt": partial("<img> elements with a literal src in a page's markup; computed alt text and components are refused."),
  "replace-link": partial("<a> elements with a literal href in a page's markup; links inside components are not reachable."),
  "set-robots-txt": partial("static/robots.txt; refused when src/routes/robots.txt/+server generates it."),
  "set-sitemap": partial("static/sitemap.xml; refused when src/routes/sitemap.xml/+server generates it."),
  "set-redirect": unsupported(IN_CODE),
  "set-header": unsupported(IN_CODE),
};
export const SVELTEKIT_SUPPORTS = supportsOf(SVELTEKIT_CAPABILITIES);

/** Where a new <svelte:head> goes: after the last top-level <script>, else at the start. */
function headInsertAt(text: string) {
  const scripts = codeRanges(text).filter(([a]) => /^<script/i.test(text.slice(a)));
  return scripts.length ? scripts[scripts.length - 1]![1] : 0;
}

export class SvelteKitAdapter implements SiteAdapter {
  readonly kind = "sveltekit";
  readonly label = "SvelteKit project";
  readonly supports = SVELTEKIT_SUPPORTS;
  private routes: Route[] | null = null;
  private constructor(private readonly fs: ConfinedFs) {}
  static async open(c: { root: string }) { return new SvelteKitAdapter(await ConfinedFs.open(c.root)); }
  get root() { return this.fs.root; }

  async listRoutes(): Promise<Route[]> {
    if (this.routes) return this.routes;
    const out: Route[] = [];
    if (await this.fs.isDir("src/routes")) {
      for (const f of await this.fs.list((r) => /(^|\/)\+page\.svelte$/.test(r), "src/routes")) {
        out.push({ file: f, ...routeFromSegments(f.slice("src/routes/".length).split("/").slice(0, -1)) });
      }
    }
    return (this.routes = out);
  }

  async detect(): Promise<Detection> {
    const pkg = await readPkg(this.fs);
    const version = pkg?.deps["@sveltejs/kit"] ?? null;
    const routes = await this.listRoutes();
    const config = await firstExisting(this.fs, ["svelte.config.js", "svelte.config.mjs", "svelte.config.ts"]);
    const facts = [version ? `@sveltejs/kit ${version} in package.json` : "@sveltejs/kit is not a dependency in package.json", config ? `configuration in ${config}` : "no svelte.config file",
      `${routes.length} pages in src/routes (${routes.filter((r) => r.dynamic).length} dynamic)`];
    const limits = ["Titles and tags computed in {…} expressions, JSON-LD, redirects and headers are refused.", "A layout's <svelte:head> renders too: a page value is added to the layout's, not instead of it, for tags other than <title>.",
      "Changes go live only after the project is rebuilt and deployed; SiteSense does not build or deploy."];
    return { ok: !!version && routes.length > 0, kind: this.kind, facts, supports: [...SVELTEKIT_SUPPORTS], limits };
  }

  async readPage(path: string): Promise<PageState | null> {
    const r = lookupRoute(await this.listRoutes(), path, "SvelteKit page");
    if ("refuse" in r) return null;
    const text = (await this.fs.read(r.file))!;
    const state: PageState = { path, source: r.file, title: null, description: null, canonical: null, robots: null, jsonLdTypes: [], images: [], links: [], dynamic: [] };
    try {
      Object.assign(state, fragmentState(text));
      const head = findBlock(text, "svelte:head");
      if (head) Object.assign(state, headState(text.slice(head.innerStart, head.innerEnd), path, r.file));
    } catch { state.dynamic.push("markup (could not be read safely)"); }
    return state;
  }

  async plan(all: PatchOp[]): Promise<Plan> {
    const { allowed: ops, refused } = splitByCapability(all, SVELTEKIT_CAPABILITIES);
    const notes: string[] = [];
    const st = new Staged(this.fs);
    for (const [path, list] of byPath(ops)) {
      const r = lookupRoute(await this.listRoutes(), path, "SvelteKit page");
      if ("refuse" in r) { for (const op of list) refused.push({ op, reason: r.refuse }); continue; }
      for (const op of list) {
        await attempt(op, refused, async () => {
          checkTemplateValue(op, true);
          const text = (await st.current(r.file))!;
          let next: string;
          if (op.kind === "set-image-alt" || op.kind === "replace-link") {
            const e = editFragment(text, op, `https://sitesense.invalid${path}`);
            next = e.html;
            notes.push(...e.notes.map((n) => `${r.file}: ${n}`));
          } else {
            const head = findBlock(text, "svelte:head");
            if (head) {
              const e = editHeadInner(text.slice(head.innerStart, head.innerEnd), op);
              next = text.slice(0, head.innerStart) + e.html + text.slice(head.innerEnd);
            } else {
              const at = headInsertAt(text);
              const e = editHeadInner("\n", op);
              const block = `<svelte:head>${e.html}</svelte:head>`;
              next = at ? `${text.slice(0, at)}\n\n${block}${text.slice(at).startsWith("\n") ? "" : "\n"}${text.slice(at)}` : `${block}\n\n${text}`;
              notes.push(`${r.file}: adds a <svelte:head> block.`);
            }
          }
          if (next === text) throw new Error("Nothing to change: the page already has this value.");
          await st.stage(r.file, next);
        });
      }
    }
    for (const op of ops) {
      if (op.kind !== "set-robots-txt" && op.kind !== "set-sitemap") continue;
      const name = op.kind === "set-robots-txt" ? "robots.txt" : "sitemap.xml";
      const endpoint = await firstExisting(this.fs, ["js", "ts"].map((e) => `src/routes/${name}/+server.${e}`));
      await planRootFile(st, op, endpoint ? { refuse: `${name} is generated by ${endpoint}; SiteSense does not rewrite code. Change it by hand.` } : `static/${name}`, refused);
    }
    notes.push("SvelteKit changes go live after the project is rebuilt and deployed.");
    return { adapter: this.kind, ops: all, edits: st.edits(), refused, notes };
  }

  read(target: string) { return this.fs.read(targetFile(target)); }
  write(target: string, value: string | null) { this.routes = null; return this.fs.write(targetFile(target), value); }
}
