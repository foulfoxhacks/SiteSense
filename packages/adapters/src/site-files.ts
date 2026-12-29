/**
 * Text formats of site-level files: robots.txt as a structured object (for frameworks that generate
 * it from code, such as Next.js app/robots.ts), and the `_headers` and `_redirects` files of
 * Cloudflare Pages and Workers static assets. Edits are line-based and keep comments and every line
 * they do not change.
 */
import { AdapterError } from "./contract";
import type { PatchOp } from "./ops";

const refuse = (m: string): never => { throw new AdapterError(m, "refused"); };

export interface RobotsRule { userAgent: string[]; allow: string[]; disallow: string[]; crawlDelay?: number }
export interface RobotsObject { rules: RobotsRule[]; sitemap: string[]; host?: string }

/**
 * Parses robots.txt into groups. Refuses what a structured robots object cannot express: unknown
 * directives, rules before any User-agent line, and several Crawl-delay values in one group.
 */
export function parseRobotsTxt(content: string): RobotsObject {
  const out: RobotsObject = { rules: [], sitemap: [] };
  let cur: RobotsRule | null = null;
  let lastWasAgent = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) refuse(`robots.txt line "${raw.slice(0, 60)}" is not a "Directive: value" line.`);
    const key = m![1]!.toLowerCase(), value = m![2]!.trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) { cur = { userAgent: [], allow: [], disallow: [] }; out.rules.push(cur); }
      cur.userAgent.push(value);
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === "sitemap") { out.sitemap.push(value); continue; }
    if (key === "host") { if (out.host !== undefined) refuse("robots.txt has more than one Host line."); out.host = value; continue; }
    if (!cur) refuse(`robots.txt has a ${m![1]} line before any User-agent line.`);
    if (key === "allow") cur!.allow.push(value);
    else if (key === "disallow") cur!.disallow.push(value);
    else if (key === "crawl-delay") {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || cur!.crawlDelay !== undefined) refuse("robots.txt has an invalid or repeated Crawl-delay.");
      cur!.crawlDelay = n;
    } else refuse(`robots.txt directive ${m![1]} cannot be expressed in a generated robots file.`);
  }
  return out;
}

const one = (a: string[]) => (a.length === 1 ? a[0]! : a);

/** The object literal value for Next.js MetadataRoute.Robots. */
export function robotsToNext(o: RobotsObject): Record<string, unknown> {
  const rules = o.rules.map((r) => ({
    userAgent: one(r.userAgent),
    ...(r.allow.length ? { allow: one(r.allow) } : {}),
    ...(r.disallow.length ? { disallow: one(r.disallow) } : {}),
    ...(r.crawlDelay !== undefined ? { crawlDelay: r.crawlDelay } : {}),
  }));
  return { rules: rules.length === 1 ? rules[0] : rules, ...(o.sitemap.length ? { sitemap: one(o.sitemap) } : {}), ...(o.host !== undefined ? { host: o.host } : {}) };
}

/** robots.txt as Next.js renders a MetadataRoute.Robots object (same order of fields). */
export function renderNextRobots(v: unknown): string {
  const o = v as { rules?: unknown; sitemap?: unknown; host?: unknown };
  const arr = (x: unknown): unknown[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);
  let s = "";
  for (const r of arr(o.rules) as Array<Record<string, unknown>>) {
    for (const ua of arr(r.userAgent ?? "*")) s += `User-Agent: ${ua}\n`;
    for (const a of arr(r.allow)) s += `Allow: ${a}\n`;
    for (const d of arr(r.disallow)) s += `Disallow: ${d}\n`;
    if (r.crawlDelay !== undefined) s += `Crawl-delay: ${r.crawlDelay}\n`;
    s += "\n";
  }
  if (o.host !== undefined) s += `Host: ${o.host}\n`;
  for (const m of arr(o.sitemap)) s += `Sitemap: ${m}\n`;
  return s;
}

/** Same rules, ignoring case of directive names, comments, blank lines and the order of Allow/Disallow in a group. */
export function sameRobots(a: string, b: string) {
  const norm = (t: string) => {
    const o = parseRobotsTxt(t);
    return JSON.stringify({ ...o, rules: o.rules.map((r) => ({ ...r, allow: [...r.allow].sort(), disallow: [...r.disallow].sort() })) });
  };
  return norm(a) === norm(b);
}

// ---- Cloudflare _redirects and _headers ---------------------------------------------

export const CF_LIMITS = { redirects: 2100, headerRules: 100, lineLength: 1000 } as const;

const eol = (t: string) => (t.includes("\r\n") ? "\r\n" : "\n");
const withEnd = (t: string, nl: string) => (t === "" || t.endsWith("\n") ? t : t + nl);

/** Sets a redirect in a `_redirects` file: replaces the rule for the same source, or appends one. */
export function setRedirectLine(before: string | null, op: Extract<PatchOp, { kind: "set-redirect" }>): string {
  const text = before ?? "";
  const nl = eol(text);
  const line = `${op.from} ${op.to} ${op.status}`;
  if (line.length > CF_LIMITS.lineLength) refuse(`The redirect rule is longer than ${CF_LIMITS.lineLength} characters.`);
  const lines = text.split(/\r?\n/);
  const rules = lines.map((l, i) => ({ l: l.trim(), i })).filter((x) => x.l && !x.l.startsWith("#"));
  const same = rules.filter((x) => x.l.split(/\s+/)[0] === op.from);
  if (same.length > 1) refuse(`_redirects has ${same.length} rules for ${op.from}; change them by hand.`);
  if (same.length === 1) {
    if (same[0]!.l.split(/\s+/).join(" ") === line) refuse(`Nothing to change: _redirects already has ${line}.`);
    lines[same[0]!.i] = line;
    return lines.join(nl);
  }
  if (rules.length + 1 > CF_LIMITS.redirects) refuse(`_redirects would have more than ${CF_LIMITS.redirects} rules (the host's limit).`);
  // A splat or placeholder rule listed earlier would match first: the new rule goes before the first one.
  const firstDynamic = rules.find((x) => /[*:]/.test(x.l.split(/\s+/)[0]!));
  if (firstDynamic) { lines.splice(firstDynamic.i, 0, line); return lines.join(nl); }
  return `${withEnd(text, nl)}${line}${nl}`;
}

/** Sets a header in a `_headers` file: replaces the header in the block for the same path, adds it to that block, or appends a block. */
export function setHeaderLine(before: string | null, op: Extract<PatchOp, { kind: "set-header" }>): string {
  const text = before ?? "";
  const nl = eol(text);
  const lines = text.split(/\r?\n/);
  const header = `${op.name}: ${op.value}`;
  if (header.length > CF_LIMITS.lineLength) refuse(`The header line is longer than ${CF_LIMITS.lineLength} characters.`);
  interface Block { path: string; at: number; headers: Array<{ name: string; at: number; indent: string; line: string }> }
  const blocks: Block[] = [];
  lines.forEach((l, i) => {
    if (!l.trim() || l.trim().startsWith("#")) return;
    if (/^\s/.test(l)) {
      const b = blocks[blocks.length - 1];
      if (!b) refuse("_headers starts with an indented line; SiteSense cannot read it.");
      const m = /^(\s+)(!?\s*[^:\s]+)\s*:?\s*(.*)$/.exec(l);
      b!.headers.push({ name: (m?.[2] ?? "").toLowerCase(), at: i, indent: m?.[1] ?? "  ", line: l.trim() });
    } else blocks.push({ path: l.trim(), at: i, headers: [] });
  });
  const mine = blocks.filter((b) => b.path === op.source);
  if (mine.length > 1) refuse(`_headers has ${mine.length} blocks for ${op.source}; change them by hand.`);
  const b = mine[0];
  if (b) {
    const h = b.headers.filter((x) => x.name === op.name.toLowerCase());
    if (h.length > 1) refuse(`_headers sets ${op.name} ${h.length} times for ${op.source}; change it by hand.`);
    if (h[0]) {
      if (h[0].line === header) refuse(`Nothing to change: _headers already sets ${header} for ${op.source}.`);
      lines[h[0].at] = `${h[0].indent}${header}`;
      return lines.join(nl);
    }
    if (b.headers.some((x) => x.name.startsWith("!") && x.name.replace(/^!\s*/, "") === op.name.toLowerCase())) refuse(`_headers detaches ${op.name} for ${op.source} (a ! line); change it by hand.`);
    const lastAt = b.headers.length ? b.headers[b.headers.length - 1]!.at : b.at;
    lines.splice(lastAt + 1, 0, `${b.headers[0]?.indent ?? "  "}${header}`);
    return lines.join(nl);
  }
  if (blocks.length + 1 > CF_LIMITS.headerRules) refuse(`_headers would have more than ${CF_LIMITS.headerRules} rules (the host's limit).`);
  const base = withEnd(text, nl);
  return `${base}${base && !base.endsWith(`${nl}${nl}`) ? nl : ""}${op.source}${nl}  ${header}${nl}`;
}

/** Reads `_redirects` rules (source, target, status). */
export function readRedirects(text: string | null) {
  return (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const [from, to, status] = l.split(/\s+/);
    return { from: from!, to: to ?? "", status: status ? Number(status) : 302 };
  });
}

/** Reads `_headers` into path → header name (lower case) → value. */
export function readHeaders(text: string | null) {
  const out = new Map<string, Map<string, string>>();
  let cur: Map<string, string> | null = null;
  for (const l of (text ?? "").split(/\r?\n/)) {
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (/^\s/.test(l)) { const m = /^\s+([^:\s]+)\s*:\s*(.*)$/.exec(l); if (m && cur) cur.set(m[1]!.toLowerCase(), m[2]!.trim()); }
    else { cur = out.get(l.trim()) ?? new Map(); out.set(l.trim(), cur); }
  }
  return out;
}
