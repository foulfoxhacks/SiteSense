/**
 * Phase E3: what the remediation page says about the site-level check and the preview's persistent
 * state. The sections are rendered to HTML and read as a person (or a screen reader) would.
 */
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PreviewRecordLine, SiteCheck } from "@/components/remediation-verification";
import { previewState, publicPreview, publicVerification, siteScopeSentence, type PreviewRecord, type SiteVerification } from "@/lib/remediation-view";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const orphan = { checkId: "links.orphan", severity: "medium", title: "Orphan page (in sitemap, no internal links)", urls: ["https://example.test/a/very/long/path/that/must/wrap/on/a/narrow/screen"] };
const checked: SiteVerification = {
  status: "checked", pages: 7, truncated: 3, byReason: { start: 1, changed: 1, linker: 2, "link-target": 3, sitemap: 0 }, linkersFrom: "crawl-1", requests: 8, delayMs: 60,
  urls: [{ url: "https://example.test/", reasons: ["start", "linker"] }], regressionsOnChanged: [], regressionsElsewhere: [orphan], narrowed: [{ ...orphan, checkId: "meta.title-duplicate", title: "Duplicate title" }],
};

const row = (over: Partial<PreviewRecord> = {}): PreviewRecord => ({
  id: "p1", workspaceId: "w", remediationId: "r", status: "ready", kind: "served", fingerprint: "f", holder: "worker-a", host: "h", leaseUntil: new Date(Date.now() + 10_000),
  generation: 1, adoptions: 0, dir: "/data/twins/x", url: "http://127.0.0.1:4000/", port: 4000, contentHash: "abc", expiresAt: new Date(Date.now() + 60_000), result: null, error: null,
  requestedBy: null, createdAt: new Date(), updatedAt: new Date(), closedAt: null, leaseValid: true, pastExpiry: false, ...over,
} as PreviewRecord);

describe("site-level verification section", () => {
  it("names the scope, what was left out, and the new problems on other pages with their URLs", () => {
    const html = renderToStaticMarkup(createElement(SiteCheck, { s: checked, after: { checked: true, clean: true, regressionsRemaining: [] } }));
    const t = text(html);
    expect(html).toMatch(/<h3 id="site-check-h"[^>]*>Other pages of the site<\/h3>/);
    expect(html).toContain('aria-labelledby="site-check-h"');
    expect(t).toContain("Audited 7 pages around the change before and after writing (1 home page, 1 changed, 2 links to a changed page, 3 linked from a changed page;");
    expect(t).not.toContain("in the sitemap"); // zero counts are not listed
    expect(t).toContain("pages robots.txt disallows were not fetched");
    expect(t).toContain("3 more neighbouring pages were left out (limit 7)");
    expect(t).toContain("Found 1 new problem after the change.");
    expect(t).toContain(`New problems on other pages Orphan page (in sitemap, no internal links) (medium): ${orphan.urls[0]}`);
    expect(t).toContain("Groups that only lost the changed page (not counted as new)");
    expect(t).toContain("the same pages were checked again and the new problems are gone");
    // Long URLs wrap at 320px instead of overflowing.
    expect(html).toMatch(/<li class="break-words">Orphan page/);
    expect(html).toMatch(/<li><span class="break-all">https:\/\/example\.test\/<\/span>/);
  });

  it("says plainly when other pages were not checked, and when problems remained after rolling back", () => {
    const t = text(renderToStaticMarkup(createElement(SiteCheck, { s: { status: "not-run", reason: "Live verification is off for this site connection." } })));
    expect(t).toContain("Other pages were not checked: Live verification is off for this site connection.");
    expect(t).not.toMatch(/No new problems/);
    const r = text(renderToStaticMarkup(createElement(SiteCheck, { s: checked, after: { checked: true, clean: false, regressionsRemaining: [orphan] } })));
    expect(r).toContain("some problems remain; they may not come from this change");
    const n = text(renderToStaticMarkup(createElement(SiteCheck, { s: { ...checked, regressionsElsewhere: [], narrowed: [], linkersFrom: null, truncated: 0 } })));
    expect(n).toContain("No new problems at medium severity or above on the pages checked.");
    expect(n).toContain("No completed crawl was available, so pages linking to the changed pages were not known.");
    expect(n).not.toContain("left out");
    expect(siteScopeSentence({ status: "not-run" })).toBe("Other pages were not checked: no reason recorded");
  });
});

describe("preview state", () => {
  it("tells a live preview from one whose worker stopped, an expired one and a failed one", () => {
    expect(previewState(row())).toBe("ready");
    expect(previewState(row({ leaseValid: false }))).toBe("holder-lost");
    expect(previewState(row({ url: null }))).toBe("holder-lost"); // claimed by a new worker that is not serving it yet
    expect(previewState(row({ pastExpiry: true }))).toBe("expired");
    expect(previewState(row({ pastExpiry: true, leaseValid: false }))).toBe("expired");
    expect(previewState(row({ status: "failed", error: "The project changed." }))).toBe("failed");
    expect(previewState(row({ kind: "source", leaseValid: false }))).toBe("ready"); // source previews have no server to keep alive
    expect(publicPreview(row({ pastExpiry: true })).url).toBeNull();
    expect(publicPreview(row({ status: "closed" })).url).toBeNull();
    expect(publicPreview(row({ leaseValid: false, adoptions: 2 }))).toMatchObject({ url: "http://127.0.0.1:4000/", holderAlive: false });
    expect(publicPreview(row({ status: "failed", error: "The project changed." })).description).toBe("The preview failed. The project changed.");
    const p = publicPreview(row({ adoptions: 2 }));
    expect(Object.keys(p)).not.toEqual(expect.arrayContaining(["dir"]));
    expect(JSON.stringify(p)).not.toMatch(/worker-a|twins/);
  });

  it("renders the state as words, with the takeover count and expiry", () => {
    const t = text(renderToStaticMarkup(createElement(PreviewRecordLine, { r: publicPreview(row({ leaseValid: false, adoptions: 1 })) })));
    expect(t).toMatch(/^Preview state: worker stopped, being taken over\. The worker serving the preview stopped renewing it .* It was taken over by another worker once\. Expires \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
    expect(text(renderToStaticMarkup(createElement(PreviewRecordLine, { r: publicPreview(row({ status: "expired" })) })))).toBe("Preview state: expired. The preview reached its time limit; its server is closed and the copy is deleted.");
  });

  it("drops the stored before-state from the verification shown", () => {
    expect(publicVerification({ ok: true, site: checked, siteBefore: { pages: [] } })).toEqual({ ok: true, site: checked });
    expect(publicVerification(null)).toBeNull();
  });
});
