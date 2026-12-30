/**
 * Typed remediation patches. A patch operation says WHAT should change on a page or site file; an
 * adapter turns it into exact edits (before/after) for one kind of site. Nothing else can be
 * written: there is no "run this code" or "write this file" operation.
 *
 * This module has no Node dependencies so the web UI can import it.
 */

export const PATCH_KINDS = [
  "set-title", "set-meta-description", "set-canonical", "set-robots-meta", "add-json-ld",
  "set-image-alt", "replace-link", "set-robots-txt", "set-sitemap", "set-redirect", "set-header",
] as const;
export type PatchKind = (typeof PATCH_KINDS)[number];

export type PatchOp =
  | { kind: "set-title"; path: string; value: string }
  | { kind: "set-meta-description"; path: string; value: string }
  | { kind: "set-canonical"; path: string; href: string }
  | { kind: "set-robots-meta"; path: string; value: string }
  | { kind: "add-json-ld"; path: string; data: Record<string, unknown> }
  | { kind: "set-image-alt"; path: string; src: string; alt: string }
  | { kind: "replace-link"; path: string; from: string; to: string }
  | { kind: "set-robots-txt"; content: string }
  | { kind: "set-sitemap"; urls: string[] }
  /** A server-side redirect from one exact path (site configuration, not a page). */
  | { kind: "set-redirect"; from: string; to: string; status: RedirectStatus }
  /** A response header for one exact path, or for every path under a prefix ("/blog/*"). */
  | { kind: "set-header"; source: string; name: HeaderName; value: string };

export const REDIRECT_STATUSES = [301, 302, 307, 308] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];

/**
 * Response headers SiteSense may set: indexing control and common security headers. Anything else
 * (cookies, CORS, caching of private data) is refused: a wrong value there breaks sites or leaks data.
 */
export const HEADER_NAMES = ["X-Robots-Tag", "Strict-Transport-Security", "X-Content-Type-Options", "Referrer-Policy", "X-Frame-Options", "Permissions-Policy", "Content-Security-Policy"] as const;
export type HeaderName = (typeof HEADER_NAMES)[number];

export const PATCH_LABELS: Record<PatchKind, string> = {
  "set-title": "Set the page title",
  "set-meta-description": "Set the meta description",
  "set-canonical": "Set the canonical URL",
  "set-robots-meta": "Set the robots meta tag",
  "add-json-ld": "Add structured data (JSON-LD)",
  "set-image-alt": "Set image alt text",
  "replace-link": "Replace a link",
  "set-robots-txt": "Replace robots.txt",
  "set-sitemap": "Replace sitemap.xml",
  "set-redirect": "Add or change a redirect",
  "set-header": "Set a response header",
};

export const LIMITS = { title: 300, description: 1000, alt: 1000, url: 2000, robotsTxt: 64_000, jsonLd: 20_000, sitemapUrls: 50_000, opsPerPlan: 50, headerValue: 2000 } as const;

export class OpError extends Error {}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function text(v: unknown, name: string, max: number, opts: { allowEmpty?: boolean; multiline?: boolean } = {}): string {
  if (typeof v !== "string") throw new OpError(`${name} must be text.`);
  const s = opts.multiline ? v.replace(/\r\n/g, "\n") : v.trim();
  if (!opts.allowEmpty && !s.trim()) throw new OpError(`${name} is empty.`);
  if (s.length > max) throw new OpError(`${name} is longer than ${max} characters.`);
  if (CONTROL.test(s) || (!opts.multiline && /[\r\n]/.test(s))) throw new OpError(`${name} contains control characters or line breaks.`);
  return s;
}

/** A site path such as "/" or "/blog/post". No query, fragment, "..", backslashes or NUL. */
export function pagePath(v: unknown): string {
  const s = text(v, "Page path", LIMITS.url);
  if (!s.startsWith("/") || s.startsWith("//")) throw new OpError("Page path must start with a single /.");
  if (/[?#\\]/.test(s) || s.includes("\0")) throw new OpError("Page path must not contain ?, # or backslashes.");
  let decoded: string;
  try { decoded = decodeURIComponent(s); } catch { throw new OpError("Page path is not valid URL encoding."); }
  if (decoded.split("/").some((seg) => seg === ".." || seg === ".")) throw new OpError("Page path must not contain . or .. segments.");
  return s;
}

/** An absolute http(s) URL, or a root-relative path when `allowRelative`. */
export function linkUrl(v: unknown, name: string, allowRelative = false): string {
  const s = text(v, name, LIMITS.url);
  if (allowRelative && s.startsWith("/") && !s.startsWith("//")) return s;
  let u: URL;
  try { u = new URL(s); } catch { throw new OpError(`${name} must be an absolute URL${allowRelative ? " or a path starting with /" : ""}.`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new OpError(`${name} must use http or https.`);
  if (u.username || u.password) throw new OpError(`${name} must not contain a user name or password.`);
  return u.toString();
}

/** "/a/b" (one exact path) or "/a/*" (every path under /a/). The only patterns every host understands alike. */
export function headerSource(v: unknown): string {
  const s = text(v, "Header path", LIMITS.url);
  if (/\s/.test(s)) throw new OpError("Header path must not contain spaces (encode them as %20).");
  if (s === "/*") return s;
  if (s.endsWith("/*")) { pagePath(s.slice(0, -1)); return s; }
  if (s.includes("*")) throw new OpError("Header path may only end in /* (every path under a folder).");
  return pagePath(s);
}

/** Robots meta values are comma-separated directives from a known set. */
const ROBOTS_DIRECTIVES = /^(index|noindex|follow|nofollow|none|all|noarchive|nosnippet|noimageindex|notranslate|max-snippet:-?\d+|max-image-preview:(none|standard|large)|max-video-preview:-?\d+|unavailable_after:.{1,60})$/i;

/** Strict validation of untrusted input (forms, API, MCP, agents). Returns a normalized op or throws OpError. */
export function validateOp(raw: unknown): PatchOp {
  if (!raw || typeof raw !== "object") throw new OpError("Each change must be an object.");
  const o = raw as Record<string, unknown>;
  switch (o.kind) {
    case "set-title": return { kind: o.kind, path: pagePath(o.path), value: text(o.value, "Title", LIMITS.title) };
    case "set-meta-description": return { kind: o.kind, path: pagePath(o.path), value: text(o.value, "Description", LIMITS.description) };
    case "set-canonical": return { kind: o.kind, path: pagePath(o.path), href: linkUrl(o.href, "Canonical URL") };
    case "set-robots-meta": {
      const value = text(o.value, "Robots value", 200).toLowerCase().split(",").map((d) => d.trim()).filter(Boolean);
      if (!value.length || !value.every((d) => ROBOTS_DIRECTIVES.test(d))) throw new OpError("Robots value must be directives such as index, follow or noindex.");
      return { kind: o.kind, path: pagePath(o.path), value: value.join(", ") };
    }
    case "add-json-ld": {
      let data = o.data;
      if (typeof data === "string") { try { data = JSON.parse(data); } catch { throw new OpError("Structured data is not valid JSON."); } }
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new OpError("Structured data must be one JSON object.");
      const d = data as Record<string, unknown>;
      if (typeof d["@context"] !== "string" || !/^https?:\/\/schema\.org\/?$/.test(d["@context"] as string)) throw new OpError('Structured data needs "@context": "https://schema.org".');
      if (typeof d["@type"] !== "string" && !Array.isArray(d["@type"])) throw new OpError('Structured data needs an "@type".');
      if (JSON.stringify(d).length > LIMITS.jsonLd) throw new OpError(`Structured data is larger than ${LIMITS.jsonLd} characters.`);
      return { kind: o.kind, path: pagePath(o.path), data: d };
    }
    case "set-image-alt": return { kind: o.kind, path: pagePath(o.path), src: text(o.src, "Image source", LIMITS.url), alt: text(o.alt, "Alt text", LIMITS.alt, { allowEmpty: true }) };
    case "replace-link": return { kind: o.kind, path: pagePath(o.path), from: text(o.from, "Old link", LIMITS.url), to: linkUrl(o.to, "New link", true) };
    case "set-robots-txt": {
      const content = text(o.content, "robots.txt", LIMITS.robotsTxt, { multiline: true });
      return { kind: o.kind, content: content.endsWith("\n") ? content : `${content}\n` };
    }
    case "set-sitemap": {
      if (!Array.isArray(o.urls) || !o.urls.length) throw new OpError("The sitemap needs at least one URL.");
      if (o.urls.length > LIMITS.sitemapUrls) throw new OpError(`A sitemap holds at most ${LIMITS.sitemapUrls} URLs.`);
      return { kind: o.kind, urls: [...new Set(o.urls.map((u) => linkUrl(u, "Sitemap URL")))] };
    }
    case "set-redirect": {
      const from = pagePath(o.from);
      if (/\s/.test(from) || (typeof o.to === "string" && /\s/.test(o.to.trim()))) throw new OpError("Redirect paths must not contain spaces (encode them as %20).");
      if (from === "/") throw new OpError("The home page cannot be redirected by SiteSense.");
      const to = linkUrl(o.to, "Redirect target", true);
      if (to === from) throw new OpError("A redirect cannot point to itself.");
      const status = o.status === undefined ? 301 : Number(o.status);
      if (!(REDIRECT_STATUSES as readonly number[]).includes(status)) throw new OpError(`Redirect status must be one of ${REDIRECT_STATUSES.join(", ")}.`);
      return { kind: o.kind, from, to, status: status as RedirectStatus };
    }
    case "set-header": {
      const name = HEADER_NAMES.find((h) => typeof o.name === "string" && h.toLowerCase() === o.name.trim().toLowerCase());
      if (!name) throw new OpError(`Header must be one of ${HEADER_NAMES.join(", ")}.`);
      let value = text(o.value, "Header value", LIMITS.headerValue);
      if (name === "X-Robots-Tag") {
        const d = value.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
        if (!d.length || !d.every((x) => ROBOTS_DIRECTIVES.test(x))) throw new OpError("X-Robots-Tag must be directives such as noindex or nofollow.");
        value = d.join(", ");
      }
      return { kind: o.kind, source: headerSource(o.source), name, value };
    }
    default: throw new OpError(`Unknown change type ${String(o.kind).slice(0, 40)}.`);
  }
}

export function validateOps(raw: unknown): PatchOp[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new OpError("Choose at least one change.");
  if (raw.length > LIMITS.opsPerPlan) throw new OpError(`At most ${LIMITS.opsPerPlan} changes at once.`);
  return raw.map(validateOp);
}

/** The page an op applies to, or null for site files. */
export const opPath = (op: PatchOp): string | null => ("path" in op ? op.path : null);

export function describeOp(op: PatchOp): string {
  switch (op.kind) {
    case "set-title": return `Title of ${op.path}: "${op.value}"`;
    case "set-meta-description": return `Description of ${op.path}: "${op.value.slice(0, 80)}${op.value.length > 80 ? "…" : ""}"`;
    case "set-canonical": return `Canonical of ${op.path}: ${op.href}`;
    case "set-robots-meta": return `Robots meta of ${op.path}: ${op.value}`;
    case "add-json-ld": return `Structured data (${String(op.data["@type"])}) on ${op.path}`;
    case "set-image-alt": return `Alt text of ${op.src} on ${op.path}: "${op.alt}"`;
    case "replace-link": return `Link ${op.from} → ${op.to} on ${op.path}`;
    case "set-robots-txt": return "Replace robots.txt";
    case "set-sitemap": return `Replace sitemap.xml (${op.urls.length} URLs)`;
    case "set-redirect": return `Redirect ${op.from} → ${op.to} (${op.status})`;
    case "set-header": return `Header ${op.name}: ${op.value.slice(0, 80)}${op.value.length > 80 ? "…" : ""} on ${op.source}`;
  }
}
