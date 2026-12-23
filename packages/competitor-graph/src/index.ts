/**
 * CompetitorGraph: pure functions over crawled pages. Everything here is computed from words and
 * links SiteSense observed in its own crawls. No search volumes, traffic, authority or other
 * estimated metrics exist in this module.
 */
import { normalizeUrl, sameSite } from "@sitesense/core";

/** English function words and web boilerplate that say nothing about a page's topic. */
const STOPWORDS = new Set(`
a about above after again against all also am an and any are aren as at be because been before being below between both but by
can cannot could did do does doing don down during each even ever every few for from further get gets got had has have having he
her here hers herself him himself his how however i if in into is isn it its itself just let like make makes made many may me
more most much must my myself new no nor not now of off often on once one only or other our ours ourselves out over own per
please same she should since so some such than that the their theirs them themselves then there these they this those through
to too two under until up upon us use used using very via was we well were what when where which while who whom why will with
within without would yes yet you your yours yourself yourselves
home page pages menu click here read learn see view more next previous back top skip content main site website copyright
reserved rights privacy policy cookie cookies terms contact login log sign subscribe newsletter share follow www http https com
`.trim().split(/\s+/));

export interface TermInput { title?: string | null; h1?: string[]; text?: string }

const tokenize = (s: string) => (s.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}][\p{L}\p{N}'-]*[\p{L}\p{N}]|[\p{L}]/gu) ?? []).map((t) => t.replace(/'s$/, ""));
const contentWord = (t: string) => t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t);

/**
 * The topic terms of one page: words and two-word phrases, weighted three times when they occur in
 * the title or h1. Returns at most `max` terms, highest weight first (ties alphabetical).
 */
export function pageTerms(p: TermInput, max = 30): string[] {
  const score = new Map<string, number>();
  // Phrases never span a sentence, a line or a heading boundary.
  const count = (s: string, w: number) => {
    for (const segment of s.split(/[.!?;:|\n\u2014()[\]{}"]+/)) countSegment(segment, w);
  };
  const countSegment = (s: string, w: number) => {
    const toks = tokenize(s);
    for (let i = 0; i < toks.length; i++) {
      const a = toks[i]!;
      if (!contentWord(a)) continue;
      score.set(a, (score.get(a) ?? 0) + w);
      const b = toks[i + 1];
      if (b && contentWord(b)) score.set(`${a} ${b}`, (score.get(`${a} ${b}`) ?? 0) + w);
    }
  };
  count(p.text ?? "", 1);
  for (const heading of [p.title ?? "", ...(p.h1 ?? [])]) count(heading, 3);
  // A phrase seen once in body text is noise; keep phrases that repeat or appear in a heading.
  return [...score.entries()]
    .filter(([t, s]) => !t.includes(" ") || s >= 2)
    .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
    .slice(0, max)
    .map(([t]) => t);
}

export interface PageTerms { url: string; terms: string[] }

/** For every term, the pages of one site that have it among their topic terms. */
export function siteTopics(pages: PageTerms[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const p of pages) for (const t of new Set(p.terms)) (out.get(t) ?? out.set(t, []).get(t)!).push(p.url);
  return out;
}

export interface TopicRow { term: string; ownPages: number; competitorPages: number; exampleOwn?: string; exampleCompetitor?: string }

export interface TopicOverlap {
  shared: TopicRow[];
  /** Topics on two or more competitor pages that none of the user's pages has. */
  competitorOnly: TopicRow[];
  /** Topics on two or more of the user's pages that no competitor page has. */
  ownOnly: TopicRow[];
  ownPages: number;
  competitorPages: number;
}

/** Compares the topic terms of the user's crawled pages with a competitor's. Counts are pages. */
export function topicOverlap(own: PageTerms[], competitor: PageTerms[], opts: { limit?: number; minPages?: number } = {}): TopicOverlap {
  const limit = opts.limit ?? 50;
  const minPages = opts.minPages ?? 2;
  const a = siteTopics(own), b = siteTopics(competitor);
  const row = (term: string): TopicRow => ({ term, ownPages: a.get(term)?.length ?? 0, competitorPages: b.get(term)?.length ?? 0, exampleOwn: a.get(term)?.[0], exampleCompetitor: b.get(term)?.[0] });
  const by = (key: "ownPages" | "competitorPages") => (x: TopicRow, y: TopicRow) => y[key] - x[key] || (y.ownPages + y.competitorPages) - (x.ownPages + x.competitorPages) || x.term.localeCompare(y.term);
  const shared = [...a.keys()].filter((t) => b.has(t)).map(row).sort((x, y) => Math.min(y.ownPages, y.competitorPages) - Math.min(x.ownPages, x.competitorPages) || by("competitorPages")(x, y));
  const competitorOnly = [...b.keys()].filter((t) => !a.has(t) && b.get(t)!.length >= minPages).map(row).sort(by("competitorPages"));
  const ownOnly = [...a.keys()].filter((t) => !b.has(t) && a.get(t)!.length >= minPages).map(row).sort(by("ownPages"));
  return { shared: shared.slice(0, limit), competitorOnly: competitorOnly.slice(0, limit), ownOnly: ownOnly.slice(0, limit), ownPages: own.length, competitorPages: competitor.length };
}

export interface ObservedLink { from: string; to: string; text: string; nofollow: boolean }
export interface DiscoveredBacklink { sourceUrl: string; targetUrl: string; anchorText: string; nofollow: boolean }

/**
 * Links from pages of one site to another site (`targetSiteUrl`, compared by host ignoring "www.").
 * Links within the target site itself are not backlinks. One entry per source and target URL.
 */
export function backlinksTo(links: ObservedLink[], targetSiteUrl: string): DiscoveredBacklink[] {
  const out = new Map<string, DiscoveredBacklink>();
  for (const l of links) {
    if (sameSite(l.from, targetSiteUrl) || !sameSite(l.to, targetSiteUrl)) continue;
    const to = normalizeUrl(l.to);
    if (!to) continue;
    const key = `${l.from} ${to}`;
    const prev = out.get(key);
    // A page may link to the same URL twice; a followed link wins over a nofollow one.
    if (!prev || (prev.nofollow && !l.nofollow)) out.set(key, { sourceUrl: l.from, targetUrl: to, anchorText: l.text.slice(0, 200), nofollow: l.nofollow });
  }
  return [...out.values()].sort((x, y) => x.sourceUrl.localeCompare(y.sourceUrl) || x.targetUrl.localeCompare(y.targetUrl));
}

export const COMPETITOR_MAX_PAGES = 2000;

export type CompetitorUrlCheck = { ok: true; url: string } | { ok: false; error: string };

/**
 * Checks a competitor URL a person typed: a full http(s) URL, not the website itself, and not a
 * site already listed as a competitor of that website. Returns the normalized start URL.
 */
export function checkCompetitorUrl(input: string, websiteUrl: string, existing: string[]): CompetitorUrlCheck {
  const raw = input.trim();
  const url = /^https?:\/\//i.test(raw) ? normalizeUrl(raw) : null;
  if (!url) return { ok: false, error: "Enter a full http:// or https:// URL, for example https://competitor.example." };
  if (sameSite(url, websiteUrl)) return { ok: false, error: "That is your own website. Enter another site to compare with." };
  if (existing.some((e) => sameSite(e, url))) return { ok: false, error: "That site is already a competitor of this website." };
  return { ok: true, url };
}
