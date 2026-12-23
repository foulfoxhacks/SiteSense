import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crawl, type CrawlResult } from "@sitesense/crawling";
import { runAudit, summarize } from "../src";
import { startFixtureSite } from "../../../tests/fixtures/site";

describe("technical audit on the fixture site", () => {
  let site: Awaited<ReturnType<typeof startFixtureSite>>;
  let res: CrawlResult;
  beforeAll(async () => {
    site = await startFixtureSite();
    res = await crawl({ startUrl: site.origin, allowPrivateNetwork: true, perHostDelayMs: 0 });
  });
  afterAll(async () => { await site.close(); });

  const ids = () => new Set(runAudit(res).map((f) => f.checkId));

  it("finds the planted defects with evidence", () => {
    const f = runAudit(res);
    const set = ids();
    for (const id of ["http.4xx", "links.broken-internal", "redirect.chain", "redirect.loop", "links.orphan", "sitemap.noindex", "sitemap.robots-blocked", "sitemap.redirect", "meta.title-duplicate", "a11y.img-alt-missing", "schema.invalid-json", "security.no-https", "content.thin", "meta.description-missing"]) {
      expect(set, id).toContain(id);
    }
    const broken = f.find((x) => x.checkId === "links.broken-internal")!;
    expect(broken.evidence.status).toBe(404);
    expect(broken.affectedUrls).toContain(`${site.origin}/`);
    const dupTitle = f.find((x) => x.checkId === "meta.title-duplicate")!;
    expect(dupTitle.evidence.title).toBe("Blog");
    expect(dupTitle.affectedUrls.length).toBe(2);
  });

  it("does not flag noindex pages for duplicate titles or the start page as orphan", () => {
    const f = runAudit(res);
    expect(f.filter((x) => x.checkId === "links.orphan").flatMap((x) => x.affectedUrls)).toEqual([`${site.origin}/orphan`]);
  });

  it("is deterministic and orders by severity", () => {
    const a = runAudit(res).map((f) => f.fingerprint);
    const b = runAudit(res).map((f) => f.fingerprint);
    expect(a).toEqual(b);
    expect(runAudit(res)[0]!.severity).toBe("critical");
    expect(summarize(runAudit(res)).critical).toBeGreaterThan(0);
  });
});
