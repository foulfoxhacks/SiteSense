/**
 * Minimal-diff HTML editing. The document is parsed (parse5 through cheerio) only to find the exact
 * source offsets of elements and attributes; the edit then replaces those characters in the original
 * text. Everything else in the file - formatting, comments, unknown markup - stays byte-for-byte.
 */
import * as cheerio from "cheerio";
type AnyNode = Exclude<Parameters<typeof cheerio.load>[0], string | Buffer | readonly unknown[]>;
import { normalizeUrl } from "@sitesense/core";
import { extractPage } from "@sitesense/crawling";
import { AdapterError, type PageState } from "./contract";

interface Range { startOffset: number; endOffset: number }
interface TagLoc extends Range { attrs?: Record<string, Range> }
interface ElLoc extends Range { startTag?: TagLoc; endTag?: Range; attrs?: Record<string, Range> }

export interface EditResult { html: string; notes: string[] }

const load = (html: string, isDocument: boolean) => cheerio.load(html, { sourceCodeLocationInfo: true } as never, isDocument);
const locOf = (el: AnyNode) => (el as { sourceCodeLocation?: ElLoc | null }).sourceCodeLocation ?? null;
const splice = (s: string, start: number, end: number, ins: string) => s.slice(0, start) + ins + s.slice(end);
export const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** JSON safe inside a <script> element: no "</script>", no "<!--", no line separators. */
export const scriptJson = (data: unknown) => JSON.stringify(data, null, 2).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

function refuse(msg: string): never { throw new AdapterError(msg, "refused"); }

/** Sets or adds one attribute on an element, in place. */
function setAttr(html: string, el: AnyNode, name: string, value: string): string {
  const loc = locOf(el);
  const tag = loc?.startTag;
  if (!loc || !tag) refuse("Could not locate the element in the source.");
  const existing = tag.attrs?.[name] ?? loc.attrs?.[name];
  const text = `${name}="${escAttr(value)}"`;
  if (existing) return splice(html, existing.startOffset, existing.endOffset, text);
  let at = tag.endOffset - 1; // the ">"
  if (html[at - 1] === "/") at -= 1;
  while (at > tag.startOffset && /\s/.test(html[at - 1]!)) at -= 1;
  return splice(html, at, at, ` ${text}`);
}

/** Removes an element; when it was alone on its line, removes the line. */
function removeEl(html: string, el: AnyNode): string {
  const loc = locOf(el);
  if (!loc) refuse("Could not locate the element in the source.");
  const lineStart = html.lastIndexOf("\n", loc.startOffset - 1) + 1;
  const nl = html.indexOf("\n", loc.endOffset);
  const lineEnd = nl === -1 ? html.length : nl + 1;
  if (/^\s*$/.test(html.slice(lineStart, loc.startOffset)) && /^\s*$/.test(html.slice(loc.endOffset, nl === -1 ? html.length : nl))) return splice(html, lineStart, lineEnd, "");
  return splice(html, loc.startOffset, loc.endOffset, "");
}

function headOf($: cheerio.CheerioAPI) {
  const head = $("head")[0];
  const loc = head ? locOf(head) : null;
  if (!head || !loc?.startTag || !loc.endTag) refuse("The page has no explicit <head>…</head> in its source, so SiteSense will not guess where to add tags.");
  return { head, loc };
}

/** Inserts a tag as the last child of <head>, matching the indentation of the other head tags. */
function headInsert(html: string, $: cheerio.CheerioAPI, snippet: string): string {
  const { head, loc } = headOf($);
  const at = loc.endTag!.startOffset;
  const lineStart = html.lastIndexOf("\n", at - 1) + 1;
  const before = html.slice(lineStart, at);
  if (!/^\s*$/.test(before)) return splice(html, at, at, snippet);
  const child = $(head).children().last()[0];
  const cl = child ? locOf(child) : null;
  let indent = `${before}  `;
  if (cl) {
    const ls = html.lastIndexOf("\n", cl.startOffset - 1) + 1;
    const w = html.slice(ls, cl.startOffset);
    if (/^\s*$/.test(w)) indent = w;
  }
  return splice(html, lineStart, lineStart, `${indent}${snippet}\n`);
}

const voidEnd = (html: string, $: cheerio.CheerioAPI) => {
  const { loc } = headOf($);
  return /<(meta|link)\b[^>]*\/>/i.test(html.slice(loc.startOffset, loc.endOffset)) ? " />" : ">";
};

const attrIs = ($: cheerio.CheerioAPI, el: AnyNode, name: string, value: string) => ($(el).attr(name) ?? "").trim().toLowerCase() === value;
const relHas = ($: cheerio.CheerioAPI, el: AnyNode, value: string) => ($(el).attr("rel") ?? "").toLowerCase().split(/\s+/).includes(value);

export function setTitle(html: string, value: string): EditResult {
  const $ = load(html, true);
  headOf($);
  const titles = $("head title").toArray();
  if (!titles.length) return { html: headInsert(html, $, `<title>${escText(value)}</title>`), notes: [] };
  let out = html;
  for (const t of titles.slice(1).reverse()) out = removeEl(out, t);
  const loc = locOf(titles[0]!);
  if (!loc?.startTag || !loc.endTag) refuse("The <title> element has no closing tag in the source.");
  out = splice(out, loc.startTag.endOffset, loc.endTag.startOffset, escText(value));
  return { html: out, notes: titles.length > 1 ? [`Removed ${titles.length - 1} extra <title> element(s).`] : [] };
}

function setMeta(html: string, name: string, value: string): EditResult {
  const $ = load(html, true);
  headOf($);
  const metas = $("head meta").toArray().filter((el) => attrIs($, el, "name", name));
  if (!metas.length) return { html: headInsert(html, $, `<meta name="${name}" content="${escAttr(value)}"${voidEnd(html, $)}`), notes: [] };
  return { html: setAttr(html, metas[0]!, "content", value), notes: metas.length > 1 ? [`The page has ${metas.length} ${name} meta tags; only the first was changed.`] : [] };
}

export const setMetaDescription = (html: string, value: string) => setMeta(html, "description", value);
export const setRobotsMeta = (html: string, value: string) => setMeta(html, "robots", value);

export function setCanonical(html: string, href: string): EditResult {
  const $ = load(html, true);
  headOf($);
  const links = $("head link").toArray().filter((el) => relHas($, el, "canonical"));
  if (!links.length) return { html: headInsert(html, $, `<link rel="canonical" href="${escAttr(href)}"${voidEnd(html, $)}`), notes: [] };
  let out = html;
  for (const l of links.slice(1).reverse()) out = removeEl(out, l);
  out = setAttr(out, links[0]!, "href", href);
  return { html: out, notes: links.length > 1 ? [`Removed ${links.length - 1} extra canonical link(s).`] : [] };
}

export function addJsonLd(html: string, data: Record<string, unknown>): EditResult {
  const $ = load(html, true);
  const json = scriptJson(data);
  const existing = $('script[type="application/ld+json" i]').toArray().some((el) => {
    try { return JSON.stringify(JSON.parse($(el).text())) === JSON.stringify(data); } catch { return false; }
  });
  if (existing) refuse("The page already has exactly this structured data.");
  return { html: headInsert(html, $, `<script type="application/ld+json">${json}</script>`), notes: [] };
}

/** Sets alt on every <img> whose src attribute is exactly `src`. Works on documents and fragments. */
export function setImageAlt(html: string, src: string, alt: string, isDocument = true): EditResult {
  const $ = load(html, isDocument);
  const imgs = $("img").toArray().filter((el) => $(el).attr("src") === src);
  if (!imgs.length) refuse(`No image with src "${src}" on this page.`);
  let out = html;
  for (const el of imgs.reverse()) out = setAttr(out, el, "alt", alt);
  return { html: out, notes: imgs.length > 1 ? [`Set alt text on ${imgs.length} images with this source.`] : [] };
}

/** Points every <a> whose href is `from` (literally or after resolving against the page URL) to `to`. */
export function replaceLink(html: string, from: string, to: string, pageUrl: string, isDocument = true): EditResult {
  const $ = load(html, isDocument);
  const want = normalizeUrl(from, pageUrl);
  const links = $("a[href]").toArray().filter((el) => {
    const h = ($(el).attr("href") ?? "").trim();
    return h === from || (want !== null && normalizeUrl(h, pageUrl) === want);
  });
  if (!links.length) refuse(`No link to ${from} on this page.`);
  let out = html;
  for (const el of links.reverse()) out = setAttr(out, el, "href", to);
  return { html: out, notes: links.length > 1 ? [`Replaced ${links.length} links.`] : [] };
}

/** SEO state of an HTML document, using the crawler's own extraction. */
export function htmlPageState(html: string, path: string, pageUrl: string, source: string): PageState {
  const x = extractPage(html, pageUrl);
  return {
    path, source, title: x.title, description: x.metaDescription, canonical: x.canonicals[0] ?? null, robots: x.metaRobots,
    jsonLdTypes: x.structuredData.flatMap((s) => s.types), images: x.images, links: x.links.map((l) => l.href), dynamic: [],
  };
}
