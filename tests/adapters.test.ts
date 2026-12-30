/**
 * Framework adapters: typed patch validation, minimal-diff HTML edits, the static HTML and Next.js
 * adapters on temporary copies of fixture projects, path confinement, and the WordPress adapter
 * against a local mock of the REST API. Nothing here writes into the repository or talks to a real site.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdapterError, applyEdits, checkAllowedRoot, ConfinedFs, inverse, NextJsAdapter, OpError, planFingerprint, readBack, setCanonical, setTitle, addJsonLd,
  StaticHtmlAdapter, suggestFor, validateOp, validateOps, WordPressAdapter, wordpressSiteUrl, allowedRoots, type PatchOp,
} from "@sitesense/adapters";
import { extractPage } from "@sitesense/crawling";
import { copyProject, hashTree, PROJECTS_DIR, removeDir } from "./fixtures/projects";
import { startWordPressMock, WP_APP_PASSWORD, WP_USER, type WordPressMock } from "./fixtures/wordpress-mock";

const ORIGIN = "https://fixture.example";
const dirs: string[] = [];
let fixtureHash: string;
const copy = async (n: "static-site" | "nextjs-app") => { const d = await copyProject(n); dirs.push(d); return d; };

beforeAll(async () => { fixtureHash = await hashTree(PROJECTS_DIR); });
afterAll(async () => {
  for (const d of dirs) await removeDir(d);
  // The fixture projects in the repository are never modified.
  expect(await hashTree(PROJECTS_DIR)).toBe(fixtureHash);
});

describe("typed patch operations", () => {
  it("accepts valid operations and normalizes them", () => {
    expect(validateOp({ kind: "set-title", path: "/a", value: "  Hello  " })).toEqual({ kind: "set-title", path: "/a", value: "Hello" });
    expect(validateOp({ kind: "set-robots-meta", path: "/", value: "INDEX,Follow" })).toMatchObject({ value: "index, follow" });
    expect(validateOp({ kind: "set-robots-txt", content: "User-agent: *\r\nAllow: /" })).toMatchObject({ content: "User-agent: *\nAllow: /\n" });
    expect(validateOp({ kind: "add-json-ld", path: "/", data: '{"@context":"https://schema.org","@type":"Organization","name":"X"}' })).toMatchObject({ data: { "@type": "Organization" } });
  });
  it("refuses unsafe or malformed input", () => {
    const bad: unknown[] = [
      { kind: "set-title", path: "/../etc/passwd", value: "x" }, { kind: "set-title", path: "/a/%2e%2e/b", value: "x" }, { kind: "set-title", path: "//evil.example/", value: "x" },
      { kind: "set-title", path: "/a?b=1", value: "x" }, { kind: "set-title", path: "a", value: "x" }, { kind: "set-title", path: "/a", value: "line\nbreak" },
      { kind: "set-title", path: "/a", value: "x".repeat(301) }, { kind: "set-canonical", path: "/", href: "javascript:alert(1)" }, { kind: "set-canonical", path: "/", href: "https://u:p@x.example/" },
      { kind: "replace-link", path: "/", from: "/a", to: "data:text/html,x" }, { kind: "set-robots-meta", path: "/", value: "index; <script>" },
      { kind: "add-json-ld", path: "/", data: { "@type": "Thing" } }, { kind: "write-file", path: "/x" }, { kind: "set-sitemap", urls: ["ftp://x.example/"] }, null,
    ];
    for (const b of bad) expect(() => validateOp(b), JSON.stringify(b)).toThrow(OpError);
    expect(() => validateOps([])).toThrow(OpError);
    expect(() => validateOps(Array(51).fill({ kind: "set-title", path: "/", value: "x" }))).toThrow(/At most 50/);
  });
});

describe("minimal-diff HTML editing", () => {
  const doc = `<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8">\n    <title>Old</title>\n  </head>\n  <body><!-- c --><p>x</p></body>\n</html>\n`;
  it("changes only the edited characters and escapes values", () => {
    const r = setTitle(doc, `Tom & "Jerry" </title><script>alert(1)</script>`).html;
    expect(r).toBe(doc.replace("<title>Old</title>", "<title>Tom &amp; \"Jerry\" &lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>"));
    expect(extractPage(r, "https://x.example/").title).toBe(`Tom & "Jerry" </title><script>alert(1)</script>`);
  });
  it("inserts new head tags with the existing indentation, and escapes attributes", () => {
    const r = setCanonical(doc, 'https://x.example/?a=1&b="2"').html;
    expect(r).toContain(`    <title>Old</title>\n    <link rel="canonical" href="https://x.example/?a=1&amp;b=&quot;2&quot;">\n  </head>`);
  });
  it("keeps JSON-LD inside its script element", () => {
    const r = addJsonLd(doc, { "@context": "https://schema.org", "@type": "Thing", name: "</script><script>alert(1)</script>" }).html;
    expect(r.match(/<\/script>/g)?.length).toBe(1);
    const x = extractPage(r, "https://x.example/");
    expect(x.structuredData[0]).toMatchObject({ valid: true, types: ["Thing"] });
    expect(JSON.parse(x.structuredData[0]!.raw).name).toBe("</script><script>alert(1)</script>");
  });
  it("refuses a page without an explicit head", () => {
    expect(() => setTitle("<p>no head</p>", "x")).toThrow(/explicit <head>/);
  });
});

describe("static HTML adapter", () => {
  it("detects the site and reads page state", async () => {
    const a = await StaticHtmlAdapter.open({ root: await copy("static-site"), origin: ORIGIN });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/3 HTML files.*no sitemap\.xml/);
    expect(await a.readPage("/")).toMatchObject({ source: "index.html", title: "Home", canonical: "/", images: [{ src: "/img/logo.svg", alt: null }] });
    expect(await a.readPage("/about")).toMatchObject({ source: "about.html", title: null, robots: "noindex" });
    expect(await a.readPage("/blog/")).toMatchObject({ source: "blog/index.html", title: "Blog" });
    expect(await a.readPage("/missing")).toBeNull();
  });

  it("plans one edit per file, applies it, reads it back, and the inverse restores every byte", async () => {
    const root = await copy("static-site");
    const before = await hashTree(root);
    const a = await StaticHtmlAdapter.open({ root, origin: ORIGIN });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/", value: "Fixture home page" },
      { kind: "set-meta-description", path: "/", value: "A fixture site for SiteSense tests." },
      { kind: "set-canonical", path: "/", href: `${ORIGIN}/` },
      { kind: "set-image-alt", path: "/", src: "/img/logo.svg", alt: "SiteSense logo" },
      { kind: "replace-link", path: "/", from: "/old-page", to: "/about" },
      { kind: "set-title", path: "/about", value: "About the fixture" },
      { kind: "set-robots-meta", path: "/about", value: "index, follow" },
      { kind: "set-title", path: "/blog/", value: "Blog" }, // removes the second <title>
      { kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" },
      { kind: "set-sitemap", urls: [`${ORIGIN}/`, `${ORIGIN}/about`] },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    expect(plan.edits.map((e) => e.label).sort()).toEqual(["about.html", "blog/index.html", "index.html", "robots.txt", "sitemap.xml"]);
    expect(plan.notes).toEqual(["blog/index.html: Removed 1 extra <title> element(s)."]);
    // Setting the value a page already has is refused as a no-op.
    expect((await a.plan([{ kind: "set-title", path: "/", value: "Home" }])).refused[0]!.reason).toMatch(/Nothing to change/);
    expect(plan.edits.find((e) => e.label === "sitemap.xml")!.before).toBeNull();
    // Only the targeted characters of index.html change: the comment and layout stay.
    const idx = plan.edits.find((e) => e.label === "index.html")!;
    expect(idx.after).toContain("<!-- keep this comment exactly as it is -->");
    expect(idx.after!.split("\n").length).toBe(idx.before!.split("\n").length + 1); // one new line: the description
    await applyEdits(a, plan.edits);
    expect(await readBack(a, plan.edits)).toEqual([]);
    expect(await a.readPage("/")).toMatchObject({ title: "Fixture home page", description: "A fixture site for SiteSense tests.", canonical: `${ORIGIN}/`, images: [{ alt: "SiteSense logo" }] });
    expect((await a.readPage("/"))!.links).toContain("/about");
    expect(await a.readPage("/about")).toMatchObject({ title: "About the fixture", robots: "index, follow" });
    expect(extractPage(await readFile(join(root, "blog", "index.html"), "utf8"), `${ORIGIN}/blog/`).titleCount).toBe(1);
    expect(await readFile(join(root, "sitemap.xml"), "utf8")).toContain(`<loc>${ORIGIN}/about</loc>`);
    // Rollback: the inverse removes the created sitemap and restores every file exactly.
    await applyEdits(a, inverse(plan.edits));
    expect(await hashTree(root)).toBe(before);
  });

  it("refuses to write when a file changed after planning, and writes nothing", async () => {
    const root = await copy("static-site");
    const a = await StaticHtmlAdapter.open({ root, origin: ORIGIN });
    const plan = await a.plan([{ kind: "set-title", path: "/", value: "New" }, { kind: "set-title", path: "/about", value: "About" }]);
    await writeFile(join(root, "about.html"), "<html><head></head></html>");
    const snapshot = await hashTree(root);
    await expect(applyEdits(a, plan.edits)).rejects.toMatchObject({ code: "conflict", written: 0 });
    expect(await hashTree(root)).toBe(snapshot);
  });

  it("reverts the changes already written when a later write fails", async () => {
    const root = await copy("static-site");
    const before = await hashTree(root);
    const a = await StaticHtmlAdapter.open({ root, origin: ORIGIN });
    const plan = await a.plan([{ kind: "set-title", path: "/", value: "New" }, { kind: "set-title", path: "/about", value: "About" }, { kind: "set-robots-txt", content: "User-agent: *\nAllow: /\n" }]);
    expect(plan.edits).toHaveLength(3);
    await expect(applyEdits(a, plan.edits, { beforeEach: (i) => { if (i === 2) throw new Error("injected fault"); } })).rejects.toMatchObject({ written: 2, reverted: true });
    expect(await hashTree(root)).toBe(before);
  });

  it("gives every distinct plan a distinct fingerprint", async () => {
    const a = await StaticHtmlAdapter.open({ root: await copy("static-site"), origin: ORIGIN });
    const p1 = await a.plan([{ kind: "set-title", path: "/", value: "A" }]);
    const p2 = await a.plan([{ kind: "set-title", path: "/", value: "B" }]);
    const f = (p: typeof p1, site = "w1") => planFingerprint({ adapter: p.adapter, site, ops: p.ops, edits: p.edits });
    expect(f(p1)).toBe(f(await a.plan([{ kind: "set-title", path: "/", value: "A" }])));
    expect(f(p1)).not.toBe(f(p2));
    expect(f(p1)).not.toBe(f(p1, "w2"));
    expect(f(p1)).not.toBe(f({ ...p1, edits: [{ ...p1.edits[0]!, after: p1.edits[0]!.after + " " }] }));
    // Object key order does not matter (PostgreSQL jsonb stores keys in its own order).
    const op = { kind: "set-image-alt", path: "/", src: "/a.png", alt: "A" } as PatchOp;
    const reordered = JSON.parse(JSON.stringify({ alt: "A", src: "/a.png", path: "/", kind: "set-image-alt" })) as PatchOp;
    expect(planFingerprint({ adapter: "static", site: "w", ops: [op], edits: p1.edits })).toBe(planFingerprint({ adapter: "static", site: "w", ops: [reordered], edits: p1.edits }));
    expect(planFingerprint({ adapter: "static", site: "w", ops: [op], edits: p1.edits })).not.toBe(planFingerprint({ adapter: "static", site: "w", ops: [{ ...op, alt: "B" } as PatchOp], edits: p1.edits }));
  });
});

describe("path confinement", () => {
  it("refuses paths that leave the root", async () => {
    const fs = await ConfinedFs.open(await copy("static-site"));
    for (const p of ["../x", "/etc/passwd", "C:/Windows/win.ini", "a/../../b", "a/./b", "index.html:stream", "", "\0"]) expect(() => fs.resolve(p), p).toThrow(AdapterError);
    expect(fs.resolve("blog/index.html")).toBe(join(fs.root, "blog", "index.html"));
  });

  it("refuses symbolic links and junctions inside the root, for reading and writing", async () => {
    const root = await copy("static-site");
    const outside = await mkdtemp(join(tmpdir(), "ss-outside-"));
    dirs.push(outside);
    await writeFile(join(outside, "secret.html"), "<html><head><title>secret</title></head></html>");
    await symlink(outside, join(root, "escape"), "junction");
    const fs = await ConfinedFs.open(root);
    await expect(fs.read("escape/secret.html")).rejects.toMatchObject({ code: "unsafe" });
    await expect(fs.write("escape/new.html", "x")).rejects.toMatchObject({ code: "unsafe" });
    await expect(fs.write("escape/secret.html", "x")).rejects.toMatchObject({ code: "unsafe" });
    expect(await readFile(join(outside, "secret.html"), "utf8")).toContain("secret");
    const a = await StaticHtmlAdapter.open({ root, origin: ORIGIN });
    const plan = await a.plan([{ kind: "set-title", path: "/escape/secret.html", value: "pwned" }]);
    expect(plan.edits).toEqual([]);
    // A link that stays inside the root is refused as well (writes through links are never made).
    await symlink(join(root, "blog"), join(root, "alias"), "junction");
    await expect(fs.write("alias/index.html", "x")).rejects.toMatchObject({ code: "unsafe" });
    await expect(fs.read("alias/index.html")).rejects.toMatchObject({ code: "unsafe" });
    // A link as the root itself is refused too.
    await symlink(root, join(outside, "rootlink"), "junction");
    await expect(ConfinedFs.open(join(outside, "rootlink"))).rejects.toMatchObject({ code: "unsafe" });
    // The detector does not descend into links.
    expect((await a.detect()).facts[0]).toMatch(/^3 HTML files/);
  });

  it("allows local adapters only under the operator's allowed roots", async () => {
    const base = await mkdtemp(join(tmpdir(), "ss-roots-"));
    dirs.push(base);
    await mkdir(join(base, "sites", "one"), { recursive: true });
    const roots = allowedRoots({ SITESENSE_DATA_DIR: base } as NodeJS.ProcessEnv);
    expect(roots).toEqual([join(base, "sites")]);
    await expect(checkAllowedRoot(join(base, "sites", "one"), roots)).resolves.toBeTruthy();
    await expect(checkAllowedRoot(join(base, "sites"), roots)).rejects.toMatchObject({ code: "unsafe" });
    await expect(checkAllowedRoot(base, roots)).rejects.toMatchObject({ code: "unsafe" });
    await expect(checkAllowedRoot(join(base, "sites", "one", "..", ".."), roots)).rejects.toMatchObject({ code: "unsafe" });
    await expect(checkAllowedRoot("relative/path", roots)).rejects.toMatchObject({ code: "unsafe" });
    await symlink(tmpdir(), join(base, "sites", "link"), "junction");
    await expect(checkAllowedRoot(join(base, "sites", "link"), roots)).rejects.toMatchObject({ code: "unsafe" });
  });
});

describe("Next.js adapter", () => {
  it("detects the App Router and its limits", async () => {
    const a = await NextJsAdapter.open({ root: await copy("nextjs-app") });
    const d = await a.detect();
    expect(d.ok).toBe(true);
    expect(d.facts.join(" ")).toMatch(/next 16\.5\.3.*App Router in app\/ with 7 pages \(1 dynamic\)/);
    expect(d.limits.join(" ")).toMatch(/robots\.txt is generated by app\/robots\.ts/);
    expect(await a.readPage("/")).toMatchObject({ source: "app/page.tsx", title: "Home", description: "The home page" });
    expect(await a.readPage("/about")).toMatchObject({ source: "app/about/page.tsx", title: "Fixture App", description: "Default description from the root layout" });
    expect(await a.readPage("/features")).toMatchObject({ canonical: "https://fixture.example/features", dynamic: expect.arrayContaining(["title"]) });
  });

  it("edits plain string literals and inserts properties conservatively", async () => {
    const root = await copy("nextjs-app");
    const before = await hashTree(root);
    const a = await NextJsAdapter.open({ root });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/", value: "Fixture home — it's new" },
      { kind: "set-canonical", path: "/", href: `${ORIGIN}/` },
      { kind: "set-robots-meta", path: "/", value: "index, follow" },
      { kind: "set-title", path: "/about", value: "About" },
      { kind: "set-canonical", path: "/features", href: `${ORIGIN}/product/features` },
      { kind: "set-sitemap", urls: [`${ORIGIN}/`] },
    ];
    const plan = await a.plan(ops);
    expect(plan.refused).toEqual([]);
    const page = plan.edits.find((e) => e.label === "app/page.tsx")!;
    // Single quotes kept, escaped; new properties inserted at the top of the object with its indentation.
    expect(page.after).toBe(page.before!.replace(`  title: 'Home',`, `  robots: 'index, follow',\n  alternates: { canonical: 'https://fixture.example/' },\n  title: 'Fixture home — it\\'s new',`));
    expect(plan.edits.find((e) => e.label === "app/about/page.tsx")!.after).toMatch(/\nexport const metadata = \{ title: "About" \};\n$/);
    expect(plan.edits.find((e) => e.label === "app/(marketing)/features/page.tsx")!.after).toContain(`alternates: { canonical: "https://fixture.example/product/features" }`);
    expect(plan.edits.find((e) => e.label === "public/sitemap.xml")!.before).toBeNull();
    await applyEdits(a, plan.edits);
    expect(await readBack(a, plan.edits)).toEqual([]);
    expect(await a.readPage("/")).toMatchObject({ title: "Fixture home — it's new", canonical: `${ORIGIN}/`, robots: "index, follow" });
    expect(await a.readPage("/about")).toMatchObject({ title: "About" });
    await applyEdits(a, inverse(plan.edits));
    expect(await hashTree(root)).toBe(before);
  });

  it("refuses what it cannot change safely, with the reason", async () => {
    const a = await NextJsAdapter.open({ root: await copy("nextjs-app") });
    const ops: PatchOp[] = [
      { kind: "set-title", path: "/blog/some-post", value: "x" },
      { kind: "set-title", path: "/contact", value: "x" },
      { kind: "set-title", path: "/pricing", value: "x" },
      { kind: "set-title", path: "/features", value: "x" },
      { kind: "set-title", path: "/team", value: "x" },
      { kind: "set-image-alt", path: "/", src: "/logo.png", alt: "x" },
      { kind: "add-json-ld", path: "/", data: { "@context": "https://schema.org", "@type": "Thing" } },
      { kind: "set-robots-txt", content: "User-agent: *\n" },
      { kind: "set-title", path: "/nowhere", value: "x" },
    ];
    const plan = await a.plan(ops);
    expect(plan.edits).toEqual([]);
    const reason = (i: number) => plan.refused.find((r) => r.op === ops[i])?.reason;
    expect(reason(0)).toMatch(/dynamic route/);
    expect(reason(1)).toMatch(/client component/);
    expect(reason(2)).toMatch(/generateMetadata/);
    expect(reason(3)).toMatch(/not a plain text value/);
    expect(reason(4)).toMatch(/spreads another object/);
    expect(reason(5)).toMatch(/JSX/);
    expect(reason(6)).toMatch(/JSX/);
    expect(reason(7)).toMatch(/generated by app\/robots\.ts/);
    expect(reason(8)).toMatch(/No App Router page/);
  });
});

describe("WordPress adapter (local mock of the REST API)", () => {
  let m: WordPressMock;
  beforeAll(async () => { m = await startWordPressMock(); });
  afterAll(async () => { await m.close(); });
  const target = () => ({ siteUrl: m.origin, username: WP_USER, appPassword: WP_APP_PASSWORD, allowPrivateNetwork: true });

  it("normalizes the site address and requires https for public sites", () => {
    expect(wordpressSiteUrl("example.com/blog/", false)).toBe("https://example.com/blog");
    expect(wordpressSiteUrl("https://example.com/wp-json", false)).toBe("https://example.com");
    expect(() => wordpressSiteUrl("http://example.com", false)).toThrow(/https/);
    expect(() => wordpressSiteUrl("https://u:p@example.com", false)).toThrow(/user name/);
  });

  it("sends Application Passwords over http only when the instance allows private networks (audit M4)", () => {
    const saved = process.env.SITESENSE_ALLOW_PRIVATE_NETWORK;
    try {
      delete process.env.SITESENSE_ALLOW_PRIVATE_NETWORK;
      expect(() => wordpressSiteUrl("http://10.0.0.5", true)).toThrow(/https/);
      process.env.SITESENSE_ALLOW_PRIVATE_NETWORK = "1";
      expect(wordpressSiteUrl("http://10.0.0.5", true)).toBe("http://10.0.0.5");
    } finally {
      if (saved === undefined) delete process.env.SITESENSE_ALLOW_PRIVATE_NETWORK;
      else process.env.SITESENSE_ALLOW_PRIVATE_NETWORK = saved;
    }
  });

  it("detects the site, the user's rights and the SEO plugin; refuses wrong credentials and private addresses", async () => {
    const d = await new WordPressAdapter(target()).detect();
    expect(d).toMatchObject({ ok: true, kind: "wordpress" });
    expect(d.facts.join(" ")).toMatch(/Fixture WP.*Fixture Editor.*can edit pages and posts.*Yoast SEO/);
    expect(d.supports).toEqual(expect.arrayContaining(["set-title", "set-meta-description", "set-image-alt", "set-robots-meta"]));
    await expect(new WordPressAdapter({ ...target(), appPassword: "wrong" }).detect()).rejects.toMatchObject({ kind: "auth" });
    await expect(new WordPressAdapter({ ...target(), allowPrivateNetwork: false }).detect()).rejects.toMatchObject({ kind: "unsafe" });
  });

  it("never follows a redirect with the credentials", async () => {
    m.script.push({ status: 301, headers: { location: "https://elsewhere.example/wp-json/" } });
    await expect(new WordPressAdapter(target()).detect()).rejects.toThrow(/redirect/);
  });

  it("plans SEO-field and content edits, refuses the rest, applies, reads back and rolls back", async () => {
    const a = new WordPressAdapter(target());
    expect(await a.readPage("/about/")).toMatchObject({ source: "page 2", title: "About us – Fixture", robots: "noindex, follow", images: [{ src: "/wp-content/uploads/team.jpg", alt: null }] });
    const ops: PatchOp[] = [
      { kind: "set-meta-description", path: "/about/", value: "Who we are." },
      { kind: "set-robots-meta", path: "/about/", value: "index, follow" },
      { kind: "set-image-alt", path: "/about/", src: "/wp-content/uploads/team.jpg", alt: "Our team" },
      { kind: "replace-link", path: "/about/", from: "/old-services/", to: "/services/" },
      { kind: "set-title", path: "/", value: "Fixture home" },
      { kind: "set-meta-description", path: "/contact/", value: "x" },
      { kind: "add-json-ld", path: "/about/", data: { "@context": "https://schema.org", "@type": "Thing" } },
      { kind: "set-sitemap", urls: [`${m.origin}/`] },
      { kind: "set-title", path: "/nope/", value: "x" },
    ];
    const plan = await a.plan(ops);
    expect(plan.edits.map((e) => e.target).sort()).toEqual(["wp:pages/2#content", "wp:pages/2#meta:_yoast_wpseo_meta-robots-noindex", "wp:pages/2#meta:_yoast_wpseo_metadesc", "wp:pages/5#meta:_yoast_wpseo_title"]);
    const reason = (i: number) => plan.refused.find((r) => r.op === ops[i])?.reason;
    expect(reason(5)).toMatch(/not exposed in this page's REST meta/);
    expect(reason(6)).toMatch(/strips script tags/);
    expect(reason(7)).toMatch(/generated by WordPress/);
    expect(reason(8)).toMatch(/No published page or post/);
    const content = plan.edits.find((e) => e.target.endsWith("#content"))!;
    expect(content.after).toBe(content.before!.replace(`class="wp-image-7"/>`, `class="wp-image-7" alt="Our team"/>`).replace(`href="/old-services/"`, `href="/services/"`));
    m.log.length = 0;
    await applyEdits(a, plan.edits);
    expect(m.log.filter((l) => l.method === "POST").map((l) => l.path).sort()).toEqual(["/wp/v2/pages/2", "/wp/v2/pages/2", "/wp/v2/pages/2", "/wp/v2/pages/5"]);
    expect(m.log.every((l) => l.auth?.startsWith("Basic "))).toBe(true);
    expect(await readBack(a, plan.edits)).toEqual([]);
    const about = m.items.find((i) => i.id === 2)!;
    expect(about.meta).toMatchObject({ _yoast_wpseo_metadesc: "Who we are.", "_yoast_wpseo_meta-robots-noindex": "2" });
    // The public page now shows the change.
    const html = await (await fetch(`${m.origin}/about/`)).text();
    expect(extractPage(html, `${m.origin}/about/`)).toMatchObject({ metaDescription: "Who we are.", metaRobots: "index, follow" });
    await applyEdits(a, inverse(plan.edits));
    expect(about.meta._yoast_wpseo_metadesc).toBe("");
    expect(about.content).toBe(content.before);
  });

  it("refuses SEO fields without an SEO plugin and reports a failed write", async () => {
    const plain = await startWordPressMock({ seo: null });
    try {
      const a = new WordPressAdapter({ ...target(), siteUrl: plain.origin });
      const plan = await a.plan([{ kind: "set-title", path: "/about/", value: "x" }, { kind: "set-image-alt", path: "/about/", src: "/wp-content/uploads/team.jpg", alt: "Team" }]);
      expect(plan.refused[0]!.reason).toMatch(/No SEO plugin/);
      expect(plan.edits).toHaveLength(1);
      plain.script.push({ status: 500, method: "POST", body: { code: "internal_server_error", message: "boom" } });
      await expect(applyEdits(a, plan.edits)).rejects.toMatchObject({ written: 0, reverted: true });
      expect(plain.items.find((i) => i.id === 2)!.content).toBe(plan.edits[0]!.before);
    } finally { await plain.close(); }
  });
});

describe("finding → remediation mapping", () => {
  it("suggests typed changes from audit evidence, filling in what follows from it", () => {
    const ctx = { siteUrl: `${ORIGIN}/`, indexableUrls: [`${ORIGIN}/`, `${ORIGIN}/a`] };
    expect(suggestFor({ checkId: "canonical.relative", affectedUrls: [`${ORIGIN}/a`], evidence: { canonical: "/a" } }, ctx)).toEqual([expect.objectContaining({ kind: "set-canonical", path: "/a", prefill: { href: `${ORIGIN}/a` }, fields: [] })]);
    expect(suggestFor({ checkId: "a11y.img-alt-missing", affectedUrls: [`${ORIGIN}/`], evidence: { images: ["/x.png", "/y.png"] } }, ctx).map((s) => s.prefill.src)).toEqual(["/x.png", "/y.png"]);
    expect(suggestFor({ checkId: "links.broken-internal", affectedUrls: [`${ORIGIN}/`, "https://other.example/"], evidence: { target: `${ORIGIN}/gone` } }, ctx)).toEqual([expect.objectContaining({ kind: "replace-link", path: "/", prefill: { from: `${ORIGIN}/gone` } })]);
    expect(suggestFor({ checkId: "sitemap.redirect", affectedUrls: [`${ORIGIN}/r`], evidence: {} }, ctx)[0]).toMatchObject({ kind: "set-sitemap", prefill: { urls: `${ORIGIN}/\n${ORIGIN}/a` } });
    expect(suggestFor({ checkId: "meta.title-missing", affectedUrls: [`${ORIGIN}/`], evidence: {} }, { ...ctx, supports: ["set-image-alt"] })).toEqual([]);
    expect(suggestFor({ checkId: "http.5xx", affectedUrls: [`${ORIGIN}/`], evidence: {} }, ctx)).toEqual([]);
  });
});
