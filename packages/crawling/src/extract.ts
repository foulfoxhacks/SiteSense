/** HTML extraction: metadata, links, structured data and main-content text. */
import * as cheerio from "cheerio";
import { normalizeUrl } from "@sitesense/core";

export interface ExtractedLink {
  href: string;
  /** Normalized absolute URL, or null when not http(s). */
  url: string | null;
  text: string;
  nofollow: boolean;
}

export interface StructuredDataItem {
  raw: string;
  valid: boolean;
  error?: string;
  types: string[];
}

export interface PageExtract {
  title: string | null;
  titleCount: number;
  metaDescription: string | null;
  canonicals: string[];
  metaRobots: string | null;
  lang: string | null;
  h1: string[];
  hreflang: Array<{ lang: string; href: string }>;
  links: ExtractedLink[];
  images: Array<{ src: string; alt: string | null }>;
  /** http:// subresources on an https page. */
  insecureResources: string[];
  renderBlocking: string[];
  structuredData: StructuredDataItem[];
  /** Visible text blocks of the main content area, nav/header/footer excluded. */
  blocks: string[];
  /** Headings of the main content in document order; `block` indexes `blocks`. Absent in crawls made before cycle 20. */
  headings?: Array<{ level: number; text: string; block: number }>;
  text: string;
  wordCount: number;
  viewport: string | null;
}

function typesOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(typesOf);
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    const own = o["@type"] ? ([] as string[]).concat(o["@type"] as string | string[]) : [];
    return [...own, ...(o["@graph"] ? typesOf(o["@graph"]) : [])];
  }
  return [];
}

export function extractPage(html: string, pageUrl: string): PageExtract {
  const $ = cheerio.load(html);
  const isHttps = pageUrl.startsWith("https:");
  const baseHref = $("base[href]").attr("href");
  const base = baseHref ? new URL(baseHref, pageUrl).toString() : pageUrl;

  const links: ExtractedLink[] = $("a[href]")
    .map((_, el) => {
      const href = ($(el).attr("href") ?? "").trim();
      const rel = ($(el).attr("rel") ?? "").toLowerCase();
      return { href, url: normalizeUrl(href, base), text: $(el).text().trim().slice(0, 200), nofollow: rel.includes("nofollow") };
    })
    .get();

  const structuredData: StructuredDataItem[] = $('script[type="application/ld+json"]')
    .map((_, el) => {
      const raw = $(el).text().trim();
      try {
        const parsed = JSON.parse(raw);
        const types = typesOf(parsed);
        return { raw, valid: true, types, error: types.length ? undefined : "No @type declared" };
      } catch (e) {
        return { raw, valid: false, types: [], error: (e as Error).message };
      }
    })
    .get();

  const insecureResources = isHttps
    ? $("img[src],script[src],link[href][rel=stylesheet],iframe[src],video[src],audio[src],source[src]")
        .map((_, el) => $(el).attr("src") ?? $(el).attr("href") ?? "")
        .get()
        .filter((s) => s.startsWith("http://"))
    : [];

  const renderBlocking = [
    ...$("head script[src]:not([async]):not([defer]):not([type=module])").map((_, el) => $(el).attr("src") ?? "").get(),
    ...$('head link[rel=stylesheet]:not([media="print"])').map((_, el) => $(el).attr("href") ?? "").get(),
  ];

  const titleEls = $("head title");
  const result = {
    title: titleEls.first().text().trim() || null,
    titleCount: titleEls.length,
    metaDescription: $('meta[name="description" i]').attr("content")?.trim() || null,
    canonicals: $('link[rel="canonical" i]').map((_, el) => $(el).attr("href") ?? "").get(),
    metaRobots: $('meta[name="robots" i]').attr("content")?.toLowerCase() ?? null,
    lang: $("html").attr("lang")?.trim() || null,
    h1: $("h1").map((_, el) => $(el).text().trim()).get(),
    hreflang: $('link[rel="alternate" i][hreflang]').map((_, el) => ({ lang: $(el).attr("hreflang") ?? "", href: normalizeUrl($(el).attr("href") ?? "", base) ?? "" })).get(),
    links,
    images: $("img").map((_, el) => ({ src: $(el).attr("src") ?? "", alt: $(el).attr("alt") ?? null })).get(),
    insecureResources,
    renderBlocking,
    structuredData,
    viewport: $('meta[name="viewport" i]').attr("content") ?? null,
  };

  // Main content: drop chrome and non-content elements, then read block text.
  $("script,style,noscript,template,svg,nav,header,footer,aside,[role=navigation],[role=banner],[role=contentinfo]").remove();
  const root = $("main").length ? $("main") : $("body");
  const blocks: string[] = [];
  const headings: Array<{ level: number; text: string; block: number }> = [];
  root.find("p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote,pre,dd,dt,figcaption,summary").each((_, el) => {
    const t = $(el).clone().children("p,li,ul,ol,table").remove().end().text().replace(/\s+/g, " ").trim();
    if (!t) return;
    const tag = (el as { tagName?: string }).tagName?.toLowerCase() ?? "";
    if (/^h[1-6]$/.test(tag)) headings.push({ level: Number(tag[1]), text: t, block: blocks.length });
    blocks.push(t);
  });
  if (blocks.length === 0) {
    const t = root.text().replace(/\s+/g, " ").trim();
    if (t) blocks.push(t);
  }
  const text = blocks.join("\n");
  return { ...result, blocks, headings, text, wordCount: text.split(/\s+/).filter(Boolean).length };
}
