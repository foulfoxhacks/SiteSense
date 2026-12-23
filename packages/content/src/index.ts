/** ContentForge (AI drafts for review) and AnswerSense (deterministic answer-engine readiness). */
import type { CrawlPage } from "@sitesense/crawling";
import type { DraftPage } from "./content-forge";

export * from "./answer-sense";
export * from "./content-forge";

/** The parts of a stored crawl page a draft is generated from. Null when the page has no HTML extract. */
export function draftPageFromSnapshot(p: CrawlPage): DraftPage | null {
  const ex = p.extract;
  if (!ex) return null;
  return { url: p.url, title: ex.title, metaDescription: ex.metaDescription, h1: ex.h1, headings: (ex.headings ?? []).map(({ level, text }) => ({ level, text })), text: ex.text };
}
