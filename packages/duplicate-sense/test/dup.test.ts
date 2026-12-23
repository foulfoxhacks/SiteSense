import { describe, expect, it } from "vitest";
import { analyzeDuplicates, jaccard, pageRank } from "../src";

const words = (seed: number, n: number) => Array.from({ length: n }, (_, i) => `w${(i * 7919 + seed * 104729) % 5000}`).join(" ");
const nav = "Home About Blog Contact Pricing Documentation";
const footer = "Copyright Example Company all rights reserved";

describe("DuplicateSense", () => {
  const body = words(1, 300);
  const pages = [
    { url: "https://x.test/a", blocks: [nav, body, footer] },
    { url: "https://x.test/b", blocks: [nav, body, footer] }, // exact
    { url: "https://x.test/c", blocks: [nav, body.split(" ").slice(0, 290).join(" ") + " " + words(9, 10), footer] }, // near
    { url: "https://x.test/d", blocks: [nav, words(2, 300), footer] },
    { url: "https://x.test/e", blocks: [nav, words(3, 300), footer] },
  ];
  const edges: Array<[string, string]> = [["https://x.test/d", "https://x.test/a"], ["https://x.test/e", "https://x.test/a"], ["https://x.test/a", "https://x.test/d"]];
  const r = analyzeDuplicates(pages, edges);

  it("excludes shared boilerplate", () => {
    expect(r.boilerplateBlocks).toBe(2);
    expect(r.pages.find((p) => p.url.endsWith("/d"))!.duplicatePercent).toBeLessThan(5);
  });
  it("detects exact and near duplicates, and clusters them", () => {
    expect(r.pairs.find((p) => p.kind === "exact")).toMatchObject({ a: "https://x.test/a", b: "https://x.test/b", similarity: 1 });
    expect(r.pairs.some((p) => p.kind === "near" && p.similarity >= 0.8)).toBe(true);
    expect(r.clusters.length).toBe(1);
    expect(r.clusters[0]!.urls).toEqual(["https://x.test/a", "https://x.test/b", "https://x.test/c"]);
    expect(r.clusters[0]!.canonicalCandidate).toBe("https://x.test/a");
  });
  it("does not pair unrelated pages", () => {
    expect(r.pairs.some((p) => p.a.endsWith("/d") || p.b.endsWith("/d"))).toBe(false);
  });
  it("prefers declared canonicals", () => {
    const r2 = analyzeDuplicates(pages.slice(0, 2).map((p) => ({ ...p, canonical: "https://x.test/b" })));
    expect(r2.clusters[0]!.canonicalCandidate).toBe("https://x.test/b");
  });
  it("computes jaccard and pagerank", () => {
    expect(jaccard(new Set([1, 2, 3]), new Set([2, 3, 4]))).toBe(0.5);
    const pr = pageRank(["a", "b", "c"], [["b", "a"], ["c", "a"], ["a", "b"]]);
    expect(pr.a).toBe(100);
    expect(pr.c).toBeLessThan(pr.b!);
  });
});
