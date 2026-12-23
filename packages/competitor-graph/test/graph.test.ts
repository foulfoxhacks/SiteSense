import { describe, expect, it } from "vitest";
import { backlinksTo, pageTerms, topicOverlap } from "../src";

describe("pageTerms", () => {
  it("keeps content words and repeated phrases, weights headings, drops stopwords and numbers", () => {
    const t = pageTerms({ title: "Crawl budget guide", h1: ["Crawl budget"], text: "The crawl budget of a site. Robots rules matter. 2026 was a year. Click here to read more." });
    expect(t.slice(0, 3)).toEqual(["budget", "crawl", "crawl budget"]); // equal weight, alphabetical
    expect(t.slice(3, 5)).toEqual(["budget guide", "guide"]);
    // Phrases do not cross a heading or sentence boundary.
    expect(t).not.toContain("guide crawl");
    expect(t).not.toContain("site robots");
    expect(t).toContain("robots");
    for (const no of ["the", "click", "here", "2026", "read", "robots rules", "site"]) expect(t).not.toContain(no);
  });
  it("is deterministic and capped", () => {
    const text = Array.from({ length: 80 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`).join(" ");
    expect(pageTerms({ text }, 10)).toHaveLength(10);
    expect(pageTerms({ text }, 10)).toEqual(pageTerms({ text }, 10));
  });
});

describe("topicOverlap", () => {
  const own = [{ url: "o1", terms: ["robots", "sitemap", "pricing"] }, { url: "o2", terms: ["robots", "pricing"] }];
  const comp = [{ url: "c1", terms: ["robots", "backlinks"] }, { url: "c2", terms: ["backlinks", "anchor"] }, { url: "c3", terms: ["robots"] }];
  it("counts pages per shared and one-sided topic", () => {
    const o = topicOverlap(own, comp);
    expect(o.shared).toEqual([{ term: "robots", ownPages: 2, competitorPages: 2, exampleOwn: "o1", exampleCompetitor: "c1" }]);
    expect(o.competitorOnly.map((r) => r.term)).toEqual(["backlinks"]); // "anchor" is on one page only
    expect(o.ownOnly.map((r) => r.term)).toEqual(["pricing"]);
    expect([o.ownPages, o.competitorPages]).toEqual([2, 3]);
  });
});

describe("backlinksTo", () => {
  it("keeps links from other sites to the target site, one per source and target, followed wins", () => {
    const links = [
      { from: "https://comp.test/a", to: "https://www.mine.test/x#frag", text: "x", nofollow: true },
      { from: "https://comp.test/a", to: "https://mine.test/x", text: "x again", nofollow: false },
      { from: "https://comp.test/a", to: "https://other.test/", text: "o", nofollow: false },
      { from: "https://mine.test/self", to: "https://mine.test/x", text: "internal", nofollow: false },
    ];
    expect(backlinksTo(links, "https://mine.test/")).toEqual([
      { sourceUrl: "https://comp.test/a", targetUrl: "https://mine.test/x", anchorText: "x again", nofollow: false },
      { sourceUrl: "https://comp.test/a", targetUrl: "https://www.mine.test/x", anchorText: "x", nofollow: true },
    ]);
  });
});

describe("checkCompetitorUrl", () => {
  it("normalizes a valid URL and refuses the own site, duplicates and non-http input", async () => {
    const { checkCompetitorUrl } = await import("../src");
    expect(checkCompetitorUrl(" https://Rival.example/blog#x ", "https://mine.example/", [])).toEqual({ ok: true, url: "https://rival.example/blog" });
    expect(checkCompetitorUrl("rival.example", "https://mine.example/", [])).toMatchObject({ ok: false });
    expect(checkCompetitorUrl("ftp://rival.example", "https://mine.example/", [])).toMatchObject({ ok: false });
    expect(checkCompetitorUrl("https://www.mine.example/about", "https://mine.example/", [])).toMatchObject({ ok: false, error: expect.stringMatching(/own website/) });
    expect(checkCompetitorUrl("http://rival.example/", "https://mine.example/", ["https://www.rival.example/"])).toMatchObject({ ok: false, error: expect.stringMatching(/already/) });
  });
});

describe("backlinksTo duplicates", () => {
  it("reports a link as followed when the page links to the same URL once with nofollow and once without", () => {
    const links = [
      { from: "https://comp.test/a", to: "https://mine.test/x", text: "sponsored", nofollow: true },
      { from: "https://comp.test/a", to: "https://mine.test/x#top", text: "editorial", nofollow: false },
    ];
    expect(backlinksTo(links, "https://mine.test/")).toEqual([{ sourceUrl: "https://comp.test/a", targetUrl: "https://mine.test/x", anchorText: "editorial", nofollow: false }]);
  });
});
