/**
 * Phase E5 framework adapters on temporary copies of fixture projects: Next.js beyond metadata
 * strings, Astro, Nuxt, SvelteKit, Express and Cloudflare Workers/Pages. For each: detection, the
 * operations it performs (planned as exact edits, applied, read back, and undone byte for byte), the
 * refusals and their reasons, path containment, and that the declared capability matrix matches what
 * plan() does. Fixture projects are never built, run or given dependencies.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adapterCapabilityMatrix, applyEdits, AstroAdapter, CAPABILITY_LEVELS, CloudflareAdapter, describeOp, ExpressAdapter, factorySupports, getAdapterFactory, inverse,
  maskExpressions, NextJsAdapter, NuxtAdapter, OpError, parseRobotsTxt, PATCH_KINDS, readBack, readHeaders, readRedirects, registerAdapter, renderNextRobots, sameRobots,
  setHeaderLine, setRedirectLine, supportsOf, SvelteKitAdapter, unmask, validateOp, type PatchKind, type PatchOp, type Plan, type SiteAdapter,
} from "@sitesense/adapters";
import { extractPage } from "@sitesense/crawling";
import { copyProject, hashTree, PROJECTS_DIR, removeDir, type FixtureProject } from "./fixtures/projects";

const ORIGIN = "https://fixture.example";
const dirs: string[] = [];
let fixtureHash: string;
const copy = async (n: FixtureProject) => { const d = await copyProject(n); dirs.push(d); return d; };
const tempDir = async () => { const d = await mkdtemp(join(tmpdir(), "ss-e5-")); dirs.push(d); return d; };

beforeAll(async () => { fixtureHash = await hashTree(PROJECTS_DIR); });
afterAll(async () => {
  for (const d of dirs) await removeDir(d);
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

const edit = (p: Plan, label: string) => {
  const e = p.edits.find((x) => x.label === label);
  if (!e) throw new Error(`no edit for ${label}; edits: ${p.edits.map((x) => x.label).join(", ")}; refused: ${JSON.stringify(p.refused)}`);
  return e;
};
const reasonOf = (p: Plan, op: PatchOp) => p.refused.find((r) => r.op === op)?.reason;

/** Applies a plan, checks the read-back, runs `check`, then the inverse, and expects the original bytes. */
async function roundTrip(a: SiteAdapter, root: string, plan: Plan, check: () => Promise<void>) {
  const before = await hashTree(root);
  await applyEdits(a, plan.edits);
  expect(await readBack(a, plan.edits)).toEqual([]);
  await check();
  await applyEdits(a, inverse(plan.edits));
  expect(await hashTree(root)).toBe(before);
}

const sampleOp = (kind: PatchKind): PatchOp => {
  switch (kind) {
    case "set-title": return { kind, path: "/", value: "T" };
    case "set-meta-description": return { kind, path: "/", value: "D" };
    case "set-canonical": return { kind, path: "/", href: `${ORIGIN}/` };
    case "set-robots-meta": return { kind, path: "/", value: "noindex" };
    case "add-json-ld": return { kind, path: "/", data: { "@context": "https://schema.org", "@type": "Thing" } };
    case "set-image-alt": return { kind, path: "/", src: "/x.png", alt: "x" };
    case "replace-link": return { kind, path: "/", from: "/a", to: "/b" };
    case "set-robots-txt": return { kind, content: "User-agent: *\nAllow: /\n" };
    case "set-sitemap": return { kind, urls: [`${ORIGIN}/`] };
    case "set-redirect": return { kind, from: "/x", to: "/y", status: 301 };
    case "set-header": return { kind, source: "/*", name: "X-Robots-Tag", value: "noindex" };
  }
};

describe("new typed operations", () => {
  it("validates redirects and headers strictly", () => {
    expect(validateOp({ kind: "set-redirect", from: "/old", to: "https://x.example/new" })).toEqual({ kind: "set-redirect", from: "/old", to: "https://x.example/new", status: 301 });
    expect(validateOp({ kind: "set-header", source: "/blog/*", name: "x-robots-tag", value: "NoIndex,NoFollow" })).toEqual({ kind: "set-header", source: "/blog/*", name: "X-Robots-Tag", value: "noindex, nofollow" });
    const bad: unknown[] = [
      { kind: "set-redirect", from: "/", to: "/a" }, { kind: "set-redirect", from: "/a", to: "/a" }, { kind: "set-redirect", from: "/a", to: "javascript:alert(1)" },
      { kind: "set-redirect", from: "/a", to: "/b", status: 200 }, { kind: "set-redirect", from: "/a/../b", to: "/c" }, { kind: "set-redirect", from: "/a b\n", to: "/c" },
      { kind: "set-header", source: "/a", name: "Set-Cookie", value: "x=1" }, { kind: "set-header", source: "/a", name: "Access-Control-Allow-Origin", value: "*" },
      { kind: "set-header", source: "/a/*/b", name: "X-Frame-Options", value: "DENY" }, { kind: "set-header", source: "/a", name: "X-Frame-Options", value: "DENY\r\nSet-Cookie: x" },
      { kind: "set-header", source: "/a", name: "X-Robots-Tag", value: "index; <script>" }, { kind: "set-header", source: "a/*", name: "X-Frame-Options", value: "DENY" },
    ];
    for (const b of bad) expect(() => validateOp(b), JSON.stringify(b)).toThrow(OpError);
    expect(describeOp({ kind: "set-redirect", from: "/a", to: "/b", status: 308 })).toBe("Redirect /a → /b (308)");
  });
});

describe("capability matrix", () => {
  it("covers every adapter and every operation, with a reason for anything not fully supported", () => {
    const rows = adapterCapabilityMatrix();
    expect(rows.map((r) => r.kind)).toEqual(["static", "nextjs", "astro", "nuxt", "sveltekit", "express", "cloudflare", "wordpress"]);
    for (const r of rows) {
      expect(r.declared).toBe(true);
      expect(Object.keys(r.capabilities).sort()).toEqual([...PATCH_KINDS].sort());
      for (const k of PATCH_KINDS) {
        expect(CAPABILITY_LEVELS).toContain(r.capabilities[k].level);
        expect(r.capabilities[k].note.length, `${r.kind} ${k}`).toBeGreaterThan(20);
      }
      expect(factorySupports(r.kind)).toEqual(supportsOf(r.capabilities));
    }
  });

  it("lists plugin adapters without a matrix as claiming nothing they did not declare", () => {
    const off = registerAdapter({ kind: "plugin-matrix", label: "Plugin", location: "folder", supports: ["set-title"], open: () => { throw new Error("unused"); } });
    try {
      const row = adapterCapabilityMatrix().find((r) => r.kind === "plugin-matrix")!;
      expect(row.declared).toBe(false);
      expect(row.capabilities["set-title"].level).toBe("partial");
      expect(row.capabilities["set-sitemap"]).toMatchObject({ level: "unsupported", note: "Not declared by the plugin." });
    } finally { off(); }
  });

  // The declared row must match behaviour: an unsupported operation is always refused with the
  // matrix's reason, and the adapter advertises exactly the supported and partial ones.
  const projects: Array<[string, FixtureProject]> = [["static", "static-site"], ["nextjs", "nextjs-full"], ["astro", "astro-site"], ["nuxt", "nuxt-app"], ["sveltekit", "sveltekit-app"], ["express", "express-app"], ["cloudflare", "cloudflare-pages"]];
  for (const [kind, project] of projects) {
    it(`${kind}: plan() refuses every unsupported operation with the matrix's reason`, async () => {
      const f = getAdapterFactory(kind)!;
      const a = await f.open({ root: await copy(project) }, { siteUrl: ORIGIN });
      const m = f.capabilities!;
      expect([...a.supports]).toEqual(supportsOf(m));
      expect((await a.detect()).supports).toEqual(supportsOf(m));
      const unsupported = PATCH_KINDS.filter((k) => m[k].level === "unsupported");
      const ops = unsupported.map(sampleOp);
      const plan = await a.plan(ops);
      expect(plan.edits).toEqual([]);
      for (const op of ops) expect(reasonOf(plan, op), `${kind} ${op.kind}`).toBe(m[op.kind].note);
    });
  }
});

describe("template expression masking", () => {
  it("masks expressions, scripts and styles, and refuses edits that touch them", () => {
    const src = `<script>const a = { b: "}" };</script>\n<h1>{x > 1 ? "a" : "b"}</h1>{#if y}<p>{'{'}</p>{/if}<style>p { color: red }</style>`;
    const m = maskExpressions(src);
    expect(m.text).not.toMatch(/[{}]/);
    expect(m.text.length).toBe(src.length);
    expect(unmask(m.text, m.exprs)).toBe(src);
    const cut = m.text.slice(0, m.text.indexOf("\uE000", 40)) + "X" + m.text.slice(m.text.indexOf("\uE000", 40) + 3);
    expect(() => unmask(cut, m.exprs)).toThrow(/expression/);
    expect(() => maskExpressions("<p>}</p>")).toThrow(/unbalanced/);
  });
});

describe("Next.js beyond metadata strings", () => {
  it("detects static robots.ts/sitemap.ts and the configuration", async () => {
    const a = await NextJsAdapter.open({ root: await copy("nextjs-full") });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/configuration in next\.config\.ts.*app\/robots\.ts returns a literal object.*app\/sitemap\.ts returns a literal array/);
    expect(await a.readPage("/")).toMatchObject({ title: "Welcome", description: "Static values returned by generateMetadata" });
    expect(await a.readPage("/docs")).toMatchObject({ title: "Documentation", robots: "index, follow" });
    expect(await a.readPage("/legal")).toMatchObject({ title: "Legal", canonical: `${ORIGIN}/legal` });
  });

  it("edits generateMetadata objects, title.absolute, robots.ts, sitemap.ts and next.config, and undoes them", async () => {
    const root = await copy("nextjs-full");
    const a = await NextJsAdapter.open({ root });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/", value: "Welcome home" },
      { kind: "set-canonical", path: "/", href: `${ORIGIN}/` },
      { kind: "set-title", path: "/docs", value: "Docs & guides" },
      { kind: "set-meta-description", path: "/legal", value: "Terms" },
      { kind: "set-robots-txt", content: "User-agent: *\nDisallow: /admin\nAllow: /\n\nUser-agent: BadBot\nDisallow: /\n\nSitemap: https://fixture.example/sitemap.xml\n" },
      { kind: "set-sitemap", urls: [`${ORIGIN}/`, `${ORIGIN}/legal`] },
      { kind: "set-redirect", from: "/old-docs", to: "/docs/start", status: 308 },
      { kind: "set-redirect", from: "/help", to: "https://help.example/", status: 302 },
      { kind: "set-header", source: "/drafts/*", name: "X-Robots-Tag", value: "noindex" },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    const page = edit(plan, "app/page.tsx");
    expect(page.after).toBe(page.before!.replace(`    title: "Welcome",`, `    alternates: { canonical: "https://fixture.example/" },\n    title: "Welcome home",`));
    expect(edit(plan, "app/docs/page.tsx").after).toContain(`title: { absolute: "Docs & guides" },`);
    expect(edit(plan, "app/legal/page.tsx").after).toContain(`description: "Terms",\n  title: "Legal",`);
    const robots = edit(plan, "app/robots.ts").after!;
    expect(robots).toContain(`userAgent: "BadBot"`);
    const sitemap = edit(plan, "app/sitemap.ts").after!;
    expect(sitemap).toContain(`{ url: "https://fixture.example/", lastModified: new Date(), priority: 1 },`);
    expect(sitemap).toContain(`{ url: "https://fixture.example/legal" },`);
    expect(sitemap).not.toContain("/docs");
    const cfg = edit(plan, "next.config.ts").after!;
    expect(cfg).toContain(`{ source: "/old-docs", destination: "/docs/start", statusCode: 308 },`);
    expect(cfg).toContain(`{ source: "/help", destination: "https://help.example/", statusCode: 302 },`);
    expect(cfg).toContain(`async headers() { return [{ source: "/drafts/:path*", headers: [{ key: "X-Robots-Tag", value: "noindex" }] }]; },`);
    expect(cfg.split("\n").length).toBe(edit(plan, "next.config.ts").before!.split("\n").length + 2);
    await roundTrip(a, root, plan, async () => {
      expect(await a.readPage("/")).toMatchObject({ title: "Welcome home", canonical: `${ORIGIN}/` });
      expect(await a.readPage("/docs")).toMatchObject({ title: "Docs & guides" });
      // The generated robots object renders (as Next.js does) to the requested rules.
      const { parseSource, defaultExportFunction, singleReturn, literalValue } = await import("@sitesense/adapters");
      const sf = parseSource("robots.ts", await readFile(join(root, "app", "robots.ts"), "utf8"));
      const value = literalValue(singleReturn(defaultExportFunction(sf)!)!)!.value;
      expect(sameRobots(renderNextRobots(value), ops[4]!.kind === "set-robots-txt" ? ops[4]!.content : "")).toBe(true);
    });
  });

  it("refuses computed metadata, a second redirect for the same source, and unsafe configurations", async () => {
    const root = await copy("nextjs-full");
    const a = await NextJsAdapter.open({ root });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/news", value: "x" },
      { kind: "set-redirect", from: "/old-docs", to: "/docs", status: 308 },
    ];
    const plan = await a.plan(ops);
    expect(reasonOf(plan, ops[0]!)).toMatch(/generateMetadata \(more than one return/);
    expect(reasonOf(plan, ops[1]!)).toMatch(/Nothing to change: next\.config already redirects \/old-docs/);
    await writeFile(join(root, "next.config.ts"), `export default { basePath: "/app" };\n`);
    const p2 = await (await NextJsAdapter.open({ root })).plan([{ kind: "set-header", source: "/", name: "X-Frame-Options", value: "DENY" }]);
    expect(p2.refused[0]!.reason).toMatch(/basePath/);
    await writeFile(join(root, "next.config.ts"), `export default async () => ({ redirects: async () => [] });\n`);
    const p3 = await (await NextJsAdapter.open({ root })).plan([{ kind: "set-redirect", from: "/a", to: "/b", status: 301 }]);
    expect(p3.refused[0]!.reason).toMatch(/computed/);
    await writeFile(join(root, "next.config.ts"), `const c = { output: "export" };\nexport default c;\n`);
    const p4 = await (await NextJsAdapter.open({ root })).plan([{ kind: "set-redirect", from: "/a", to: "/b", status: 301 }]);
    expect(p4.refused[0]!.reason).toMatch(/static export/);
  });

  it("creates a next.config when the project has none", async () => {
    const root = await copy("nextjs-app");
    const a = await NextJsAdapter.open({ root });
    const plan = await a.plan([{ kind: "set-redirect", from: "/a", to: "/b", status: 301 }]);
    const e = edit(plan, "next.config.mjs");
    expect(e.before).toBeNull();
    expect(e.after).toContain(`async redirects() { return [{ source: "/a", destination: "/b", statusCode: 301 }]; }`);
    expect(plan.notes.join(" ")).toMatch(/created/);
    await roundTrip(a, root, plan, async () => undefined);
  });
});

describe("Astro adapter", () => {
  it("detects the project and reads pages, including layout props", async () => {
    const a = await AstroAdapter.open({ root: await copy("astro-site") });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/astro 5\.16\.0.*astro\.config\.mjs.*5 pages in src\/pages \(1 dynamic, 1 Markdown\/HTML\)/);
    expect(await a.readPage("/")).toMatchObject({ source: "src/pages/index.astro", title: "Astro fixture", canonical: `${ORIGIN}/`, images: [{ src: "/img/hero.png", alt: null }], links: ["/old-blog"] });
    expect(await a.readPage("/about")).toMatchObject({ title: "About us" });
    expect(await a.readPage("/computed")).toMatchObject({ title: null, dynamic: expect.arrayContaining(["title"]) });
  });

  it("edits the page head, layout props, markup, public files and redirects, and undoes them", async () => {
    const root = await copy("astro-site");
    const a = await AstroAdapter.open({ root });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/", value: "Astro home" },
      { kind: "set-meta-description", path: "/", value: "Home & more" },
      { kind: "set-robots-meta", path: "/", value: "index, follow" },
      { kind: "set-image-alt", path: "/", src: "/img/hero.png", alt: "Hero" },
      { kind: "replace-link", path: "/", from: "/old-blog", to: "/blog" },
      { kind: "set-title", path: "/about", value: "About the team" },
      { kind: "set-meta-description", path: "/about", value: "Who we are" },
      { kind: "set-robots-txt", content: "User-agent: *\nDisallow: /drafts\n" },
      { kind: "set-sitemap", urls: [`${ORIGIN}/`] },
      { kind: "set-redirect", from: "/old-blog", to: "/blog", status: 308 },
      { kind: "set-redirect", from: "/legacy", to: "/", status: 301 },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    const idx = edit(plan, "src/pages/index.astro");
    expect(idx.after).toContain(`<title>Astro home</title>`);
    expect(idx.after).toContain(`    <meta name="description" content="Home &amp; more" />\n    <meta name="robots" content="index, follow" />\n  </head>`);
    expect(idx.after).toContain(`<img src="/img/hero.png" alt="Hero" />`);
    expect(idx.after).toContain(`{[1, 2].map((n) => <p>{n > 1 ? "many" : "one"}</p>)}`);
    expect(idx.after).toContain(`---\nconst year = 2026;\n---\n`);
    expect(edit(plan, "src/pages/about.astro").after).toContain(`<Base title="About the team" description="Who we are">`);
    expect(edit(plan, "astro.config.mjs").after).toContain(`"/legacy": { status: 301, destination: "/" },\n    "/old-blog": { status: 308, destination: "/blog" },`);
    expect(edit(plan, "public/sitemap.xml").before).toBeNull();
    await roundTrip(a, root, plan, async () => {
      expect(await a.readPage("/")).toMatchObject({ title: "Astro home", description: "Home & more", robots: "index, follow", images: [{ src: "/img/hero.png", alt: "Hero" }], links: ["/blog"] });
      expect(await a.readPage("/about")).toMatchObject({ title: "About the team", description: "Who we are" });
    });
  });

  it("refuses computed values, Markdown pages, dynamic routes, unconfirmed layouts and generated sitemaps", async () => {
    const root = await copy("astro-site");
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/computed", value: "x" },
      { kind: "set-image-alt", path: "/computed", src: "/x.png", alt: "x" },
      { kind: "set-title", path: "/notes", value: "x" },
      { kind: "set-title", path: "/blog/a", value: "x" },
      { kind: "set-canonical", path: "/about", href: `${ORIGIN}/about` },
      { kind: "set-title", path: "/", value: "Uses {braces}" },
    ];
    const plan = await (await AstroAdapter.open({ root })).plan(ops);
    expect(plan.edits).toEqual([]);
    expect(reasonOf(plan, ops[0]!)).toMatch(/expression/);
    expect(reasonOf(plan, ops[1]!)).toMatch(/expression/);
    expect(reasonOf(plan, ops[2]!)).toMatch(/Markdown/);
    expect(reasonOf(plan, ops[3]!)).toMatch(/dynamic route/);
    expect(reasonOf(plan, ops[4]!)).toMatch(/layout component/);
    expect(reasonOf(plan, ops[5]!)).toMatch(/start an expression/);
    await writeFile(join(root, "src", "layouts", "Base.astro"), "<html><head><title>Fixed</title></head><body><slot /></body></html>\n");
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { astro: "5.16.0", "@astrojs/sitemap": "3.6.0" } }));
    const p2 = await (await AstroAdapter.open({ root })).plan([{ kind: "set-title", path: "/about", value: "x" }, { kind: "set-sitemap", urls: [`${ORIGIN}/`] }]);
    expect(p2.refused.map((r) => r.reason).join(" ")).toMatch(/does not render the title prop.*@astrojs\/sitemap/);
  });
});

describe("Nuxt adapter", () => {
  it("detects the project and reads useSeoMeta/useHead values", async () => {
    const a = await NuxtAdapter.open({ root: await copy("nuxt-app") });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/nuxt 4\.2\.1.*nuxt\.config\.ts.*6 pages in pages\/ \(1 dynamic\)/);
    expect(await a.readPage("/")).toMatchObject({ title: "Nuxt fixture", description: "The home page", images: [{ src: "/img/team.jpg", alt: null }] });
    expect(await a.readPage("/about")).toMatchObject({ title: "About", canonical: null });
  });

  it("edits script setup calls, the template, public files and routeRules, and undoes them", async () => {
    const root = await copy("nuxt-app");
    const a = await NuxtAdapter.open({ root });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/", value: "Nuxt home" },
      { kind: "set-robots-meta", path: "/", value: "noindex" },
      { kind: "set-image-alt", path: "/", src: "/img/team.jpg", alt: "The team" },
      { kind: "replace-link", path: "/", from: "/old-pricing", to: "/pricing" },
      { kind: "set-title", path: "/about", value: "About us" },
      { kind: "set-canonical", path: "/about", href: `${ORIGIN}/about` },
      { kind: "set-meta-description", path: "/contact", value: "Write to us" },
      { kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" },
      { kind: "set-redirect", from: "/old-pricing", to: "/plans", status: 308 },
      { kind: "set-header", source: "/admin/*", name: "X-Robots-Tag", value: "noindex, nofollow" },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    const idx = edit(plan, "pages/index.vue").after!;
    expect(idx).toContain(`useSeoMeta({\n  robots: 'noindex',\n  title: 'Nuxt home',`);
    expect(idx).toContain(`<img src="/img/team.jpg" alt="The team" />`);
    expect(idx).toContain(`<img :src="dynamicSrc" alt="bound" />`);
    expect(idx).toContain(`<h1>Home {{ visits }}</h1>`);
    expect(edit(plan, "pages/about.vue").after).toContain(`link: [{ rel: "icon", href: "/favicon.ico" }, { rel: "canonical", href: "https://fixture.example/about" }],`);
    expect(edit(plan, "pages/contact.vue").after).toMatch(/^<script setup>\nuseSeoMeta\(\{ description: "Write to us" \}\);\n<\/script>\n\n<template>/);
    const cfg = edit(plan, "nuxt.config.ts").after!;
    expect(cfg).toContain(`"/old-pricing": { redirect: { to: "/plans", statusCode: 308 } },`);
    expect(cfg).toContain(`"/admin/**": { headers: { "X-Robots-Tag": "noindex, nofollow" } },`);
    await roundTrip(a, root, plan, async () => {
      expect(await a.readPage("/")).toMatchObject({ title: "Nuxt home", robots: "noindex", images: expect.arrayContaining([{ src: "/img/team.jpg", alt: "The team" }]) });
      expect(await a.readPage("/about")).toMatchObject({ canonical: `${ORIGIN}/about` });
      expect(await a.readPage("/contact")).toMatchObject({ description: "Write to us" });
    });
  });

  it("refuses computed values, Options API pages, bound attributes, dynamic routes and SEO modules", async () => {
    const root = await copy("nuxt-app");
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/computed", value: "x" },
      { kind: "set-title", path: "/legacy", value: "x" },
      { kind: "set-image-alt", path: "/about", src: "/a.png", alt: "x" },
      { kind: "set-title", path: "/products/1", value: "x" },
      { kind: "add-json-ld", path: "/", data: { "@context": "https://schema.org", "@type": "Thing" } },
    ];
    const plan = await (await NuxtAdapter.open({ root })).plan(ops);
    expect(plan.edits).toEqual([]);
    expect(reasonOf(plan, ops[0]!)).toMatch(/not a plain text value/);
    expect(reasonOf(plan, ops[1]!)).toMatch(/Options API/);
    expect(reasonOf(plan, ops[2]!)).toMatch(/:alt/);
    expect(reasonOf(plan, ops[3]!)).toMatch(/dynamic route/);
    expect(reasonOf(plan, ops[4]!)).toMatch(/useSchemaOrg/);
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { nuxt: "4.2.1", "@nuxtjs/sitemap": "7.4.0" } }));
    const p2 = await (await NuxtAdapter.open({ root })).plan([{ kind: "set-sitemap", urls: [`${ORIGIN}/`] }]);
    expect(p2.refused[0]!.reason).toMatch(/@nuxtjs\/sitemap/);
  });
});

describe("SvelteKit adapter", () => {
  it("detects the project and reads svelte:head", async () => {
    const a = await SvelteKitAdapter.open({ root: await copy("sveltekit-app") });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/@sveltejs\/kit 2\.48\.0.*4 pages in src\/routes \(1 dynamic\)/);
    expect(await a.readPage("/")).toMatchObject({ title: "SvelteKit fixture", description: "The home page", images: [{ src: "/hero.png", alt: null }], links: ["/old"] });
    expect(await a.readPage("/computed")).toMatchObject({ title: null, dynamic: expect.arrayContaining(["title", "description"]) });
  });

  it("edits svelte:head (adding it when missing), markup and static files, and undoes them", async () => {
    const root = await copy("sveltekit-app");
    const a = await SvelteKitAdapter.open({ root });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/", value: "Svelte home" },
      { kind: "set-canonical", path: "/", href: `${ORIGIN}/` },
      { kind: "set-image-alt", path: "/", src: "/hero.png", alt: "Hero image" },
      { kind: "replace-link", path: "/", from: "/old", to: "/about" },
      { kind: "set-title", path: "/about", value: "About" },
      { kind: "set-meta-description", path: "/about", value: "About us" },
      { kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    const home = edit(plan, "src/routes/+page.svelte");
    expect(home.after).toContain(`\t<title>Svelte home</title>\n\t<meta name="description" content="The home page" />\n\t<link rel="canonical" href="https://fixture.example/" />\n</svelte:head>`);
    expect(home.after).toContain(`{#if count > 1}`);
    expect(home.after).toContain(`<img src="/hero.png" alt="Hero image" />`);
    expect(edit(plan, "src/routes/about/+page.svelte").after).toBe(`<script>\n  export let data;\n</script>\n\n<svelte:head>\n  <title>About</title>\n  <meta name="description" content="About us">\n</svelte:head>\n\n<h1>About</h1>\n`);
    await roundTrip(a, root, plan, async () => {
      expect(await a.readPage("/")).toMatchObject({ title: "Svelte home", canonical: `${ORIGIN}/`, links: ["/about"] });
      expect(await a.readPage("/about")).toMatchObject({ title: "About", description: "About us" });
    });
  });

  it("refuses computed head values, dynamic routes, generated files, redirects and headers", async () => {
    const root = await copy("sveltekit-app");
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/computed", value: "x" },
      { kind: "set-meta-description", path: "/computed", value: "x" },
      { kind: "set-title", path: "/blog/a", value: "x" },
      { kind: "set-sitemap", urls: [`${ORIGIN}/`] },
      { kind: "set-redirect", from: "/a", to: "/b", status: 301 },
    ];
    const plan = await (await SvelteKitAdapter.open({ root })).plan(ops);
    expect(plan.edits).toEqual([]);
    expect(reasonOf(plan, ops[0]!)).toMatch(/expression/);
    expect(reasonOf(plan, ops[1]!)).toMatch(/expression/);
    expect(reasonOf(plan, ops[2]!)).toMatch(/dynamic route/);
    expect(reasonOf(plan, ops[3]!)).toMatch(/generated by src\/routes\/sitemap\.xml\/\+server\.ts/);
    expect(reasonOf(plan, ops[4]!)).toMatch(/hooks/);
  });
});

describe("Express adapter", () => {
  it("finds static folders and route handlers by reading the server code", async () => {
    const a = await ExpressAdapter.open({ root: await copy("express-app"), origin: ORIGIN });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/express 5\.1\.0.*static folders: public at \/ \(src\/server\.js\).*2 route handlers/);
    expect(d.limits.join(" ")).toMatch(/Not read: src\/server\.js: a static folder whose path is computed/);
    expect(await a.readPage("/about")).toMatchObject({ source: "public/about.html", title: null });
    expect(await a.readPage("/docs/")).toMatchObject({ source: "public/docs/index.html", title: "Docs" });
  });

  it("edits static HTML files and robots.txt, and undoes them", async () => {
    const root = await copy("express-app");
    const a = await ExpressAdapter.open({ root, origin: ORIGIN });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/about", value: "About Express" },
      { kind: "add-json-ld", path: "/", data: { "@context": "https://schema.org", "@type": "Organization", name: "Fixture" } },
      { kind: "set-image-alt", path: "/", src: "/logo.png", alt: "Logo" },
      { kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    expect(plan.edits.map((e) => e.label).sort()).toEqual(["public/about.html", "public/index.html", "public/robots.txt"]);
    await roundTrip(a, root, plan, async () => {
      expect(await a.readPage("/about")).toMatchObject({ title: "About Express" });
      expect(extractPage(await readFile(join(root, "public", "index.html"), "utf8"), `${ORIGIN}/`).structuredData[0]).toMatchObject({ types: ["Organization"] });
    });
  });

  it("refuses pages answered by route handlers, templates and code-level config", async () => {
    const root = await copy("express-app");
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/dashboard", value: "x" },
      { kind: "set-title", path: "/products/7", value: "x" },
      { kind: "set-header", source: "/*", name: "X-Frame-Options", value: "DENY" },
    ];
    const plan = await (await ExpressAdapter.open({ root, origin: ORIGIN })).plan(ops);
    expect(plan.edits).toEqual([]);
    expect(reasonOf(plan, ops[0]!)).toMatch(/also answered by a route handler/);
    expect(reasonOf(plan, ops[1]!)).toMatch(/rendered by a route handler/);
    expect(reasonOf(plan, ops[2]!)).toMatch(/helmet/);
  });

  it("ignores static folders outside the project folder", async () => {
    const root = await copy("express-app");
    await writeFile(join(root, "src", "server.js"), `const express = require("express");\nconst app = express();\napp.use(express.static("../../outside"));\napp.use(express.static("/etc"));\n`);
    const a = await ExpressAdapter.open({ root, origin: ORIGIN });
    const d = await a.detect();
    expect(d.ok).toBe(false);
    expect(d.limits.join(" ")).toMatch(/\.\.\/\.\.\/outside is not a folder inside the project/);
    expect((await a.plan([{ kind: "set-title", path: "/", value: "x" }])).refused[0]!.reason).toMatch(/No express\.static folder/);
  });
});

describe("Cloudflare Workers and Pages adapter", () => {
  it("detects a Pages project from wrangler.toml and a Worker from wrangler.jsonc", async () => {
    const pages = await CloudflareAdapter.open({ root: await copy("cloudflare-pages"), origin: ORIGIN });
    const d = await pages.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/wrangler\.toml \(name fixture-pages\).*static assets in site\/ \(wrangler\.toml pages_build_output_dir\).*2 HTML files; _headers present; _redirects present/);
    const worker = await CloudflareAdapter.open({ root: await copy("cloudflare-worker"), origin: ORIGIN });
    const w = await worker.detect();
    expect(w.facts.join(" ")).toMatch(/wrangler\.jsonc \(name fixture-worker\).*static assets in public\/ \(wrangler\.jsonc assets\.directory\).*Worker script src\/index\.ts/);
    expect(await worker.readPage("/")).toMatchObject({ title: "Worker fixture" });
  });

  it("edits pages, _headers and _redirects with minimal changes, and undoes them", async () => {
    const root = await copy("cloudflare-pages");
    const a = await CloudflareAdapter.open({ root, origin: ORIGIN });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/about", value: "About Pages" },
      { kind: "replace-link", path: "/", from: "/old", to: "/about" },
      { kind: "set-redirect", from: "/old", to: "/about/", status: 308 },
      { kind: "set-redirect", from: "/team", to: "/about", status: 301 },
      { kind: "set-header", source: "/*", name: "Referrer-Policy", value: "no-referrer" },
      { kind: "set-header", source: "/drafts/*", name: "X-Robots-Tag", value: "noindex" },
      { kind: "set-sitemap", urls: [`${ORIGIN}/`, `${ORIGIN}/about`] },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    expect(edit(plan, "site/_redirects").after).toBe("# Old URLs\n/old /about/ 308\n/team /about 301\n/blog/* /news/:splat 301\n");
    expect(edit(plan, "site/_headers").after).toBe("# Security headers for every page\n/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n\n/drafts/*\n  X-Robots-Tag: noindex\n");
    await roundTrip(a, root, plan, async () => {
      expect(readRedirects(await readFile(join(root, "site", "_redirects"), "utf8"))).toContainEqual({ from: "/team", to: "/about", status: 301 });
      expect(readHeaders(await readFile(join(root, "site", "_headers"), "utf8")).get("/drafts/*")?.get("x-robots-tag")).toBe("noindex");
      expect(await a.readPage("/about")).toMatchObject({ title: "About Pages" });
    });
  });

  it("creates _headers and _redirects in a Worker's assets folder", async () => {
    const root = await copy("cloudflare-worker");
    const a = await CloudflareAdapter.open({ root, origin: ORIGIN });
    const plan = await a.plan([{ kind: "set-redirect", from: "/a", to: "/", status: 302 }, { kind: "set-header", source: "/", name: "X-Frame-Options", value: "DENY" }]);
    expect(edit(plan, "public/_redirects")).toMatchObject({ before: null, after: "/a / 302\n" });
    expect(edit(plan, "public/_headers")).toMatchObject({ before: null, after: "/\n  X-Frame-Options: DENY\n" });
    await roundTrip(a, root, plan, async () => undefined);
  });

  it("refuses an assets folder outside the project and reports build output", async () => {
    const parent = await tempDir();
    const root = join(parent, "proj");
    await mkdir(join(parent, "outside"), { recursive: true });
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(parent, "outside", "index.html"), "<html><head><title>Outside</title></head></html>");
    await writeFile(join(root, "wrangler.json"), JSON.stringify({ name: "x", assets: { directory: "../outside" } }));
    const a = await CloudflareAdapter.open({ root, origin: ORIGIN });
    expect((await a.detect()).ok).toBe(false);
    const plan = await a.plan([{ kind: "set-title", path: "/", value: "x" }, { kind: "set-header", source: "/", name: "X-Frame-Options", value: "DENY" }, { kind: "set-robots-txt", content: "User-agent: *\n" }]);
    expect(plan.edits).toEqual([]);
    for (const r of plan.refused) expect(r.reason).toMatch(/not a folder inside the project/);
    await writeFile(join(root, "wrangler.json"), JSON.stringify({ name: "x", assets: { directory: "dist" } }));
    await writeFile(join(root, ".gitignore"), "dist/\n");
    const d = await (await CloudflareAdapter.open({ root, origin: ORIGIN })).detect();
    expect(d.limits.join(" ")).toMatch(/dist\/ looks like build output/);
  });
});

describe("site file formats", () => {
  it("edits _redirects: same source replaced, new rules before splats, limits and no-ops refused", () => {
    expect(setRedirectLine(null, { kind: "set-redirect", from: "/a", to: "/b", status: 301 })).toBe("/a /b 301\n");
    expect(setRedirectLine("/x/* /y 301\r\n", { kind: "set-redirect", from: "/a", to: "/b", status: 302 })).toBe("/a /b 302\r\n/x/* /y 301\r\n");
    expect(() => setRedirectLine("/a /b 301\n", { kind: "set-redirect", from: "/a", to: "/b", status: 301 })).toThrow(/Nothing to change/);
    expect(() => setRedirectLine("/a /b 301\n/a /c 301\n", { kind: "set-redirect", from: "/a", to: "/d", status: 301 })).toThrow(/2 rules/);
    expect(() => setRedirectLine(Array.from({ length: 2100 }, (_, i) => `/p${i} /q 301`).join("\n"), { kind: "set-redirect", from: "/a", to: "/b", status: 301 })).toThrow(/2100/);
  });
  it("edits _headers: replace, add to block, new block, detach lines refused", () => {
    const op = (source: string, value: string): Extract<PatchOp, { kind: "set-header" }> => ({ kind: "set-header", source, name: "X-Frame-Options", value });
    expect(setHeaderLine("/a\n\tX-Frame-Options: SAMEORIGIN\n", op("/a", "DENY"))).toBe("/a\n\tX-Frame-Options: DENY\n");
    expect(() => setHeaderLine("/a\n  ! X-Frame-Options\n", op("/a", "DENY"))).toThrow(/detaches/);
    expect(() => setHeaderLine("  X-Frame-Options: DENY\n", op("/a", "DENY"))).toThrow(/indented/);
  });
  it("parses robots.txt into groups and refuses what a robots object cannot express", () => {
    expect(parseRobotsTxt("User-agent: a\nUser-agent: b\nDisallow: /x\nCrawl-delay: 2\nSitemap: https://x.example/s.xml\n")).toEqual({ rules: [{ userAgent: ["a", "b"], allow: [], disallow: ["/x"], crawlDelay: 2 }], sitemap: ["https://x.example/s.xml"] });
    expect(() => parseRobotsTxt("Disallow: /\n")).toThrow(/before any User-agent/);
    expect(() => parseRobotsTxt("User-agent: *\nNoindex: /x\n")).toThrow(/cannot be expressed/);
  });
});
