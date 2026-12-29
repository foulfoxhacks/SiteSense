/**
 * Edits inside component templates (Astro, Svelte, Vue) with the same minimal-diff HTML functions as
 * static pages, without ever touching code. Every `{…}` expression (Astro and Svelte expressions,
 * Svelte blocks, Vue `{{ }}` interpolation) is first replaced by inert placeholder characters of the
 * same length, so the HTML parser sees plain text and an edit can only replace literal markup. If an
 * edit would remove or split a placeholder - for example a `<title>{title}</title>` computed in code -
 * it is refused. Values containing braces are refused where braces start an expression.
 */
import * as cheerio from "cheerio";
import { AdapterError, type PageState } from "./contract";
import { htmlPageState, type EditResult } from "./html-edit";
import { editHtml } from "./static";
import type { PatchOp } from "./ops";

const START = "\uE000", FILL = "\uE001";
const MASK = /[\uE000\uE001]/;

function refuse(msg: string): never { throw new AdapterError(msg, "refused"); }

export interface Masked { text: string; exprs: string[] }

/**
 * Replaces each balanced `{…}` (quotes inside respected), and the content of every <script> and
 * <style> element, with START + FILL… of the same length.
 */
export function maskExpressions(src: string): Masked {
  if (MASK.test(src)) refuse("The file contains private-use characters SiteSense uses internally; change it by hand.");
  let out = "";
  const exprs: string[] = [];
  const code = new Map<number, number>();
  const re = /<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  for (let m: RegExpExecArray | null; (m = re.exec(src)); ) if (m[2]) code.set(m.index + m[0].indexOf(">") + 1, m[2].length);
  let i = 0;
  while (i < src.length) {
    const len = code.get(i);
    if (len) { exprs.push(src.slice(i, i + len)); out += START + FILL.repeat(len - 1); i += len; continue; }
    if (src[i] !== "{") {
      if (src[i] === "}") refuse("The template has an unbalanced } ; SiteSense cannot read it safely.");
      out += src[i++];
      continue;
    }
    let depth = 0, j = i, q: string | null = null;
    for (; j < src.length; j++) {
      const c = src[j]!;
      if (q) { if (c === "\\") { j++; continue; } if (c === q) q = null; continue; }
      if (c === '"' || c === "'" || c === "`") { q = c; continue; }
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) break;
    }
    if (j >= src.length) refuse("The template has an unbalanced { ; SiteSense cannot read it safely.");
    const e = src.slice(i, j + 1);
    exprs.push(e);
    out += START + FILL.repeat(e.length - 1);
    i = j + 1;
  }
  return { text: out, exprs };
}

/** Puts the expressions back. Refuses when an edit removed, split or duplicated one. */
export function unmask(text: string, exprs: string[]): string {
  let out = "", k = 0, i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === FILL) refuse("The change would alter an expression in the template (a value computed in code); change it by hand.");
    if (c !== START) { out += c; i++; continue; }
    const e = exprs[k++];
    if (e === undefined) refuse("The change would duplicate an expression in the template; change it by hand.");
    for (let n = 1; n < e.length; n++) if (text[i + n] !== FILL) refuse("The change would alter an expression in the template (a value computed in code); change it by hand.");
    out += e;
    i += e.length;
  }
  if (k !== exprs.length) refuse("The change would remove an expression from the template (a value computed in code); change it by hand.");
  return out;
}

/** Text values written into Astro or Svelte markup must not start an expression. */
export function checkTemplateValue(op: PatchOp, braces: boolean) {
  if (!braces) return;
  const vals = Object.values(op).filter((v): v is string => typeof v === "string");
  if (vals.some((v) => /[{}]/.test(v))) refuse("The value contains { or }, which start an expression in this template language; change it by hand.");
}

const PRE = "<!doctype html><html><head>", POST = "</head><body></body></html>";

/** Applies a head op (title, description, canonical, robots) to the inner HTML of a head block. */
export function editHeadInner(inner: string, op: PatchOp): EditResult {
  const m = maskExpressions(inner);
  const r = editHtml(`${PRE}${m.text}${POST}`, op, "https://sitesense.invalid/");
  if (!r.html.startsWith(PRE) || !r.html.endsWith(POST)) refuse("The head block could not be edited in place; change it by hand.");
  return { html: unmask(r.html.slice(PRE.length, r.html.length - POST.length), m.exprs), notes: r.notes };
}

/** Applies a body op (image alt, link) to a template fragment. */
export function editFragment(fragment: string, op: PatchOp, pageUrl: string, vue = false): EditResult {
  const m = maskExpressions(fragment);
  if (vue && op.kind === "set-image-alt") {
    for (const tag of m.text.match(/<img\b[^>]*>/gi) ?? []) {
      if (/\ssrc\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] === op.src && /\s(?::|v-bind:)alt\s*=/i.test(tag)) refuse(`The image ${op.src} binds its alt text in code (:alt); change it by hand.`);
    }
  }
  if (vue && op.kind === "replace-link" && /\s(?::|v-bind:)href\s*=/i.test(m.text) && !/\shref\s*=/i.test(m.text)) refuse("Links in this template are bound in code (:href); change them by hand.");
  const r = editHtml(m.text, op, pageUrl, false);
  if (r.html === m.text) refuse("Nothing to change: the page already has this value.");
  return { html: unmask(r.html, m.exprs), notes: r.notes };
}

/** SEO state of a head block's inner HTML; values computed in expressions are reported as dynamic. */
export function headState(inner: string, path: string, source: string): Pick<PageState, "title" | "description" | "canonical" | "robots" | "jsonLdTypes" | "dynamic"> {
  const m = maskExpressions(inner);
  const s = htmlPageState(`${PRE}${m.text}${POST}`, path, `https://sitesense.invalid${path}`, source);
  const dynamic: string[] = [];
  const clean = (k: string, v: string | null) => (v !== null && MASK.test(v) ? (dynamic.push(k), null) : v);
  return { title: clean("title", s.title), description: clean("description", s.description), canonical: clean("canonical", s.canonical), robots: clean("robots", s.robots), jsonLdTypes: s.jsonLdTypes, dynamic };
}

/** Images and links with literal values in a template fragment. */
export function fragmentState(fragment: string): Pick<PageState, "images" | "links"> {
  const m = maskExpressions(fragment);
  const $ = cheerio.load(m.text, {}, false);
  const images = $("img").toArray().map((el) => ({ src: $(el).attr("src") ?? "", alt: $(el).attr("alt") ?? null })).filter((i) => i.src && !MASK.test(i.src)).map((i) => ({ ...i, alt: i.alt !== null && MASK.test(i.alt) ? null : i.alt }));
  const links = $("a[href]").toArray().map((el) => $(el).attr("href")!.trim()).filter((h) => h && !MASK.test(h));
  return { images, links };
}

/** Ranges [start, end) of <script> and <style> elements, which are code, not markup. */
export function codeRanges(src: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  for (let m: RegExpExecArray | null; (m = re.exec(src)); ) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** The first `<tag …>…</tag>` outside script/style, as offsets of its inner content. */
export function findBlock(src: string, tag: string): { open: number; innerStart: number; innerEnd: number; close: number } | null {
  const code = codeRanges(src);
  const re = new RegExp(`<${tag.replace(":", "\\:")}(\\s[^>]*)?>`, "gi");
  for (let m: RegExpExecArray | null; (m = re.exec(src)); ) {
    if (code.some(([a, b]) => m!.index >= a && m!.index < b)) continue;
    const innerStart = m.index + m[0].length;
    const closeRe = new RegExp(`</${tag.replace(":", "\\:")}\\s*>`, "gi");
    closeRe.lastIndex = innerStart;
    const c = closeRe.exec(src);
    if (!c) refuse(`<${tag}> has no closing tag; SiteSense cannot read it safely.`);
    return { open: m.index, innerStart, innerEnd: c!.index, close: c!.index + c![0].length };
  }
  return null;
}

/** Route path segments: "(group)" folders are invisible, "[x]" segments are dynamic. */
export function routeFromSegments(segs: string[]) {
  const visible = segs.filter((s) => !/^\(.*\)$/.test(s));
  return { path: `/${visible.join("/")}`, dynamic: visible.some((s) => s.includes("[")) };
}

/** Normalizes a page path for route lookup ("/a/" → "/a"). */
export function routeKey(path: string): string | null {
  const p = (path.length > 1 ? path.replace(/\/+$/, "") : path) || "/";
  try { return decodeURIComponent(p); } catch { return null; }
}

/** Whether a dynamic route pattern (with [x] and [...x] segments) matches a path. */
export function dynamicMatch(pattern: string, path: string) {
  const rs = pattern.split("/").filter(Boolean), segs = path.split("/").filter(Boolean);
  const rest = rs.findIndex((s) => s.startsWith("[...") || s.startsWith("[[..."));
  if (rest >= 0) return rs.slice(0, rest).every((s, i) => s.includes("[") || s === segs[i]) && segs.length >= rest;
  return rs.length === segs.length && rs.every((s, i) => s.includes("[") || s === segs[i]);
}
