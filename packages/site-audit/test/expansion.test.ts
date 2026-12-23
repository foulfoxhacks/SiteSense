import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crawl, robotsDirectives, type CrawlResult } from "@sitesense/crawling";
import { checkHreflang, runAudit, type Finding } from "../src";
import { startAuditSite } from "../../../tests/fixtures/audit-site";

describe("robots directives", () => {
  it("treats none as noindex, nofollow and scopes header directives to one crawler", () => {
    expect(robotsDirectives("none")).toMatchObject({ noindex: true, nofollow: true });
    expect(robotsDirectives("index, follow")).toMatchObject({ noindex: false, nofollow: false });
    expect(robotsDirectives(null, "noindex")).toMatchObject({ noindex: true });
    expect(robotsDirectives(null, "otherbot: noindex")).toMatchObject({ noindex: false });
    expect(robotsDirectives(null, "googlebot: noindex, nofollow")).toMatchObject({ noindex: true, nofollow: true });
    expect(robotsDirectives(null, "unavailable_after: 2027-01-01, noarchive")).toMatchObject({ noindex: false });
  });
});

describe("hreflang codes", () => {
  it("accepts ISO 639-1 with optional script and ISO 3166-1 region", () => {
    for (const ok of ["en", "en-GB", "en-gb", "zh-Hant-TW", "zh-Hans", "es-419", "x-default", "pt-BR"]) expect(checkHreflang(ok), ok).toEqual({ ok: true });
  });
  it("rejects common mistakes with a reason and, where certain, a fix", () => {
    expect(checkHreflang("en-UK")).toMatchObject({ ok: false, suggestion: "en-GB" });
    expect(checkHreflang("en_GB")).toMatchObject({ ok: false, suggestion: "en-GB" });
    expect(checkHreflang("eng")).toMatchObject({ ok: false });
    expect(checkHreflang("xx-US")).toMatchObject({ ok: false });
    expect(checkHreflang("en-ZZ")).toMatchObject({ ok: false });
    expect(checkHreflang("en-GB-x")).toMatchObject({ ok: false });
  });
});

describe("SiteAudit expansion on the audit fixture site", () => {
  let site: Awaited<ReturnType<typeof startAuditSite>>;
  let res: CrawlResult;
  let f: Finding[];
  const u = (p: string) => `${site.origin}${p}`;
  const of = (id: string) => f.filter((x) => x.checkId === id);
  const on = (id: string, path: string) => of(id).filter((x) => x.affectedUrls.includes(u(path)));

  beforeAll(async () => {
    site = await startAuditSite();
    res = await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 0 });
    f = runAudit(res);
  });
  afterAll(async () => { await site.close(); });

  it("finds canonical chains, loops, redirecting, blocked and noindex targets", () => {
    expect(on("canonical.chain", "/canon-src")[0]!.evidence).toMatchObject({ canonical: u("/canon-mid"), targetCanonical: u("/canon-final") });
    // Canonical targets nobody links to are fetched as references, within the crawl budget.
    expect(res.pages.find((p) => p.url === u("/moved"))?.via).toBe("reference");
    expect(on("canonical.non-200", "/canon-redirect")[0]!.evidence).toMatchObject({ canonical: u("/moved"), redirectsTo: u("/canon-final") });
    expect(on("canonical.robots-blocked", "/canon-blocked")).toHaveLength(1);
    expect(on("canonical.to-noindex", "/canon-noindex")[0]!.evidence).toMatchObject({ metaRobots: "none" });
    expect(of("canonical.loop")).toHaveLength(1);
    expect(of("canonical.loop")[0]!.affectedUrls.sort()).toEqual([u("/loop-a"), u("/loop-b")]);
    expect(on("canonical.cross-domain", "/cross")).toHaveLength(1);
    // Self-canonical pages raise nothing.
    expect(f.filter((x) => x.checkId.startsWith("canonical.") && x.affectedUrls.includes(u("/canon-final")))).toEqual([]);
  });

  it("reads noindex from the X-Robots-Tag header and from robots none", () => {
    expect(on("canonical.noindex-conflict", "/hdr-noindex")[0]!.evidence).toMatchObject({ xRobotsTag: "noindex" });
    expect(on("sitemap.noindex", "/none")).toHaveLength(1);
    expect(on("sitemap.noindex", "/scoped")).toEqual([]);
  });

  it("flags sitemap URLs that are canonicalized elsewhere", () => {
    expect(on("sitemap.canonicalized", "/canon-src")[0]!.evidence).toEqual({ canonical: u("/canon-mid") });
    expect(on("sitemap.canonicalized", "/canon-final")).toEqual([]);
  });

  it("validates hreflang codes, targets, duplicates, self references and x-default", () => {
    expect(on("hreflang.invalid-code", "/")[0]!.evidence).toMatchObject({ hreflang: "en-UK", suggestion: "en-GB" });
    expect(on("hreflang.invalid-code", "/uk")[0]!.evidence).toMatchObject({ hreflang: "en_GB", suggestion: "en-GB" });
    const bad = on("hreflang.bad-target", "/").map((x) => x.evidence);
    expect(bad).toContainEqual(expect.objectContaining({ alternate: u("/fr"), problem: "is noindex" }));
    expect(bad).toContainEqual(expect.objectContaining({ alternate: u("/es-old"), problem: `redirects to ${u("/es")}` }));
    expect(on("hreflang.no-return", "/").map((x) => x.evidence.alternate)).toContain(u("/uk"));
    expect(on("hreflang.duplicate-code", "/de")[0]!.evidence).toMatchObject({ hreflang: "de" });
    expect(on("hreflang.missing-self", "/nl")).toHaveLength(1);
    expect(on("hreflang.missing-self", "/de")).toEqual([]);
    const xd = of("hreflang.no-x-default");
    expect(xd).toHaveLength(1);
    expect(xd[0]!.affectedUrls).toContain(u("/"));
    expect(xd[0]!.affectedUrls).not.toContain(u("/de"));
  });

  it("checks schema.org types, context and Google's required properties", () => {
    const req = on("schema.missing-required", "/schema").map((x) => x.evidence);
    expect(req).toContainEqual(expect.objectContaining({ type: "Product", missing: ["offers or review or aggregateRating"] }));
    expect(req).toContainEqual(expect.objectContaining({ type: "Question", missing: ["acceptedAnswer"] }));
    expect(req).toContainEqual(expect.objectContaining({ type: "Answer", missing: ["text"] }));
    for (const r of req) expect(String(r.reference)).toMatch(/^https:\/\/developers\.google\.com\/search\/docs\/appearance\/structured-data\//);
    expect(on("schema.missing-recommended", "/schema").map((x) => x.evidence)).toContainEqual(expect.objectContaining({ type: "Product", missing: ["image", "description"] }));
    expect(on("schema.type-case", "/schema")[0]!.evidence).toEqual({ type: "product", expected: "Product" });
    expect(on("schema.unknown-type", "/schema")[0]!.evidence).toMatchObject({ type: "Organisation", didYouMean: "Organization" });
    expect(on("schema.context-missing", "/schema")[0]!.evidence).toEqual({ blocks: 1 });
    expect(on("schema.invalid-date", "/schema")[0]!.evidence).toEqual({ property: "Article.datePublished", value: "23/12/2026" });
    const crumbs = on("schema.breadcrumb-invalid", "/schema")[0]!.evidence.problems as string[];
    expect(crumbs.join(" | ")).toMatch(/positions should run 1, 2, 3/);
    expect(crumbs.join(" | ")).toMatch(/except the last needs an item URL/);
  });

  it("raises no structured-data findings for complete markup or a Question outside an FAQPage", () => {
    expect(f.filter((x) => x.category === "structured-data" && x.affectedUrls.includes(u("/schema-ok")))).toEqual([]);
    expect(f.filter((x) => x.category === "structured-data" && x.affectedUrls.includes(u("/qa")))).toEqual([]);
  });

  it("keeps fingerprints unique and stable", () => {
    const fps = f.map((x) => x.fingerprint);
    expect(new Set(fps).size).toBe(fps.length);
    expect(runAudit(res).map((x) => x.fingerprint)).toEqual(fps);
  });
});
