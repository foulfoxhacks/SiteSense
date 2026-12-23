/**
 * AnswerSense: deterministic answer-engine readiness checks over a crawl.
 *
 * It reads only what the crawler stored (main-content blocks, headings, JSON-LD) and never calls an
 * AI model. Every finding carries the heading, passage or markup it is about. Required properties of
 * FAQPage/HowTo markup are SiteAudit's structured-data checks; AnswerSense checks whether marked-up
 * questions and answers are visible on the page and whether question headings are answered.
 */
import type { CrawlPage } from "@sitesense/crawling";
import { schemaTypeName, type Finding, type FindingDraft } from "@sitesense/site-audit";

export interface AnswerOptions {
  /** A first passage shorter than this (in words) is reported as too short to stand alone. */
  minAnswerWords?: number;
  /** A first passage longer than this is reported as long. */
  maxAnswerWords?: number;
}

export type AnswerState = "concise" | "short" | "long" | "missing";

export interface QuestionHeading {
  text: string;
  level: number;
  /** The first block after the heading, unless the next block is another heading. */
  answer: string | null;
  answerWords: number;
  state: AnswerState;
}

export interface PageReadiness {
  url: string;
  title: string | null;
  questions: QuestionHeading[];
  faqItems: number;
  faqVisible: number;
  howToSteps: number;
  /** "ready": at least one concise answer and no problems; "needs-work": problems found; "no-questions": nothing to check. */
  status: "ready" | "needs-work" | "no-questions" | "recrawl";
}

export interface EntitySummary {
  /** Organization or Person entities declared in JSON-LD, by name, with the pages declaring them. */
  entities: Array<{ type: string; name: string; sameAs: string[]; url: string | null; pages: string[] }>;
}

export interface AnswerReport {
  pages: PageReadiness[];
  entity: EntitySummary;
  findings: Finding[];
}

const QUESTION_WORDS = /^(what|why|how|when|where|who|whom|whose|which|can|could|does|do|did|is|are|was|were|should|will|would|may|must|has|have)\b/i;

/** A heading is a question when it ends with "?" or starts with an English question word. */
export function isQuestion(text: string) {
  const t = text.trim();
  return t.endsWith("?") || QUESTION_WORDS.test(t);
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
/** Lower-case, strip tags and punctuation, collapse spaces, so markup text can be found in visible text. */
export function normalizeText(s: string) {
  return s.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

type Node = Record<string, unknown>;
function nodes(value: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(value)) for (const v of value) nodes(v, out);
  else if (value && typeof value === "object") {
    const o = value as Node;
    out.push(o);
    for (const v of Object.values(o)) if (v && typeof v === "object") nodes(v, out);
  }
  return out;
}
const typesOf = (n: Node) => ([] as unknown[]).concat(n["@type"] ?? []).filter((x): x is string => typeof x === "string").map((x) => schemaTypeName(x) ?? x);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const textOf = (v: unknown): string | null => str(v) ?? (v && typeof v === "object" && !Array.isArray(v) ? str((v as Node).text) ?? str((v as Node).name) : null);

const ENTITY_TYPES = new Set(["Organization", "Corporation", "LocalBusiness", "NGO", "EducationalOrganization", "GovernmentOrganization", "NewsMediaOrganization", "OnlineBusiness", "OnlineStore", "MedicalOrganization", "ProfessionalService", "SportsOrganization", "Store", "Restaurant", "Person"]);
const isEntityType = (t: string) => ENTITY_TYPES.has(t) || /(Organization|Business)$/.test(t);

export function analyzeAnswerReadiness(pages: CrawlPage[], opts: AnswerOptions = {}): AnswerReport {
  const minWords = opts.minAnswerWords ?? 10;
  const maxWords = opts.maxAnswerWords ?? 80;
  const findings: Finding[] = [];
  const add = (f: FindingDraft) => findings.push({ ...f, fingerprint: f.fingerprint ?? `${f.checkId}:${[...f.affectedUrls].sort().join("|")}` });
  const out: PageReadiness[] = [];
  const entities = new Map<string, EntitySummary["entities"][number]>();

  for (const p of pages) {
    const ex = p.extract;
    if (!ex || p.status !== 200) continue;
    if (!ex.headings) {
      out.push({ url: p.url, title: ex.title, questions: [], faqItems: 0, faqVisible: 0, howToSteps: 0, status: "recrawl" });
      continue;
    }
    const headingAt = new Set(ex.headings.map((h) => h.block));
    const questions: QuestionHeading[] = ex.headings.filter((h) => isQuestion(h.text)).map((h) => {
      const next = h.block + 1;
      const answer = next < ex.blocks.length && !headingAt.has(next) ? ex.blocks[next]! : null;
      const n = answer ? words(answer) : 0;
      const state: AnswerState = !answer ? "missing" : n < minWords ? "short" : n > maxWords ? "long" : "concise";
      return { text: h.text, level: h.level, answer, answerWords: n, state };
    });
    let problems = 0;
    for (const q of questions) {
      const evidence = { heading: q.text, level: `h${q.level}`, ...(q.answer ? { passage: q.answer.slice(0, 300), words: q.answerWords } : {}) };
      const fp = (id: string) => `${id}:${p.url}:${q.text}`;
      if (q.state === "missing") { problems++; add({ checkId: "answer.no-passage", category: "content", severity: "medium", title: "Question heading with no answer under it", affectedUrls: [p.url], evidence, fingerprint: fp("answer.no-passage"), remediation: "Put a short, self-contained answer directly under the question heading, before any sub-headings." }); }
      else if (q.state === "long") { problems++; add({ checkId: "answer.long-passage", category: "content", severity: "low", title: `First answer passage is ${q.answerWords} words`, affectedUrls: [p.url], evidence, fingerprint: fp("answer.long-passage"), remediation: `Open with a direct answer of about ${minWords} to ${maxWords} words, then give the detail. Answer engines tend to quote the first passage under a question.` }); }
      else if (q.state === "short") add({ checkId: "answer.short-passage", category: "content", severity: "info", title: `First answer passage is ${q.answerWords} words`, affectedUrls: [p.url], evidence, fingerprint: fp("answer.short-passage"), remediation: "Check that the passage answers the question on its own, without the heading or the surrounding text." });
    }

    const visible = ` ${normalizeText(ex.text)} `;
    /** Visible when its first 160 characters (whole words) appear in the page's main text. */
    const seen = (s: string) => {
      const n = normalizeText(s);
      const key = n.length > 160 ? n.slice(0, 160).replace(/ \S*$/, "") : n;
      return key.length > 0 && visible.includes(` ${key} `);
    };
    let faqItems = 0, faqVisible = 0, howToSteps = 0;
    const hidden: Array<{ question: string; part: string }> = [];
    let hasFaqMarkup = false;
    for (const sd of ex.structuredData) {
      if (!sd.valid) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(sd.raw); } catch { continue; }
      for (const n of nodes(parsed)) {
        const types = typesOf(n);
        if (types.includes("FAQPage") || types.includes("QAPage")) hasFaqMarkup = true;
        if (types.includes("Question")) {
          const q = str(n.name);
          const a = textOf(([] as unknown[]).concat(n.acceptedAnswer ?? [])[0]);
          if (!q) continue;
          faqItems++;
          const qOk = seen(q), aOk = !a || seen(a);
          if (qOk && aOk) faqVisible++;
          else hidden.push({ question: q, part: !qOk ? "question" : "answer" });
        }
        if (types.includes("HowTo")) {
          const steps = ([] as unknown[]).concat(n.step ?? []);
          howToSteps += steps.length;
          if (!steps.length) { problems++; add({ checkId: "answer.howto-no-steps", category: "structured-data", severity: "medium", title: "HowTo markup without steps", affectedUrls: [p.url], evidence: { name: str(n.name) }, remediation: "List each step as a HowToStep in step, matching the steps shown on the page." }); }
        }
        if (types.some(isEntityType)) {
          const name = str(n.name);
          if (name) {
            const type = types.find(isEntityType)!;
            const key = `${type === "Person" ? "Person" : "Organization"}:${name.toLowerCase()}`;
            const e = entities.get(key) ?? { type, name, sameAs: [], url: null, pages: [] };
            for (const s of ([] as unknown[]).concat(n.sameAs ?? [])) if (typeof s === "string" && !e.sameAs.includes(s)) e.sameAs.push(s);
            e.url ??= str(n.url);
            if (!e.pages.includes(p.url)) e.pages.push(p.url);
            entities.set(key, e);
          }
        }
      }
    }
    if (hidden.length) { problems++; add({ checkId: "answer.faq-not-visible", category: "structured-data", severity: "medium", title: `${hidden.length} marked-up question${hidden.length === 1 ? "" : "s"} not found on the page`, affectedUrls: [p.url], evidence: { items: hidden.slice(0, 10) }, remediation: "FAQ markup must describe questions and answers that people can see on the page. Show them, or remove them from the markup." }); }
    const concise = questions.filter((q) => q.state === "concise").length;
    if (!hasFaqMarkup && concise >= 2) add({ checkId: "answer.faq-candidate", category: "structured-data", severity: "info", title: `${concise} answered questions without FAQ markup`, affectedUrls: [p.url], evidence: { questions: questions.filter((q) => q.state === "concise").map((q) => q.text).slice(0, 10) }, remediation: "If these are frequently asked questions with one answer each, FAQPage markup makes the pairs explicit to machines. Google shows FAQ rich results only for well-known government and health sites, so treat this as optional." });
    const status: PageReadiness["status"] = !questions.length && !faqItems ? "no-questions" : problems ? "needs-work" : concise || faqVisible ? "ready" : "needs-work";
    out.push({ url: p.url, title: ex.title, questions, faqItems, faqVisible, howToSteps, status });
  }

  const ents = [...entities.values()];
  const checked = out.filter((p) => p.status !== "recrawl").map((p) => p.url);
  if (checked.length) {
    const orgs = ents.filter((e) => e.type !== "Person");
    if (!ents.length) add({ checkId: "entity.none", category: "structured-data", severity: "medium", title: "No Organization or Person declared", affectedUrls: checked.slice(0, 1), evidence: { pagesChecked: checked.length }, fingerprint: "entity.none", remediation: "Declare who is behind the site with Organization (or Person) markup on the home page: name, url, logo and sameAs links to its official profiles." });
    else {
      if (orgs.length > 1) add({ checkId: "entity.name-conflict", category: "structured-data", severity: "low", title: `${orgs.length} different organization names`, affectedUrls: [...new Set(orgs.flatMap((e) => e.pages))].slice(0, 50), evidence: { names: orgs.map((e) => e.name) }, fingerprint: "entity.name-conflict", remediation: "Use one name for the organization everywhere, or mark the others as separate entities on purpose (for example a parent organization)." });
      if (!ents.some((e) => e.sameAs.length)) add({ checkId: "entity.no-same-as", category: "structured-data", severity: "low", title: "Organization has no sameAs links", affectedUrls: [...new Set(ents.flatMap((e) => e.pages))].slice(0, 50), evidence: { entities: ents.map((e) => e.name) }, fingerprint: "entity.no-same-as", remediation: "Add sameAs links to the organization's official profiles (for example Wikipedia, Wikidata, LinkedIn) so machines can tell which entity it is." });
    }
  }
  const order = ["critical", "high", "medium", "low", "info"];
  findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  return { pages: out, entity: { entities: ents }, findings };
}
