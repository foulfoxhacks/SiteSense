/**
 * Which audit findings a typed remediation can fix, and the change to propose for each. A suggestion
 * is a starting point for a person (or an agent's proposal) - values that need judgement, such as a
 * new title, are left for the person to write; values that follow from the evidence, such as an
 * absolute canonical or a sitemap of indexable pages, are filled in.
 */
import type { PatchKind } from "./ops";

/** Audit check id → the patch kinds that address it. */
export const FINDING_REMEDIATIONS: Record<string, readonly PatchKind[]> = {
  "meta.title-missing": ["set-title"],
  "meta.title-long": ["set-title"],
  "meta.title-duplicate": ["set-title"],
  "meta.title-multiple": ["set-title"],
  "meta.description-missing": ["set-meta-description"],
  "meta.description-long": ["set-meta-description"],
  "meta.description-duplicate": ["set-meta-description"],
  "canonical.relative": ["set-canonical"],
  "canonical.non-200": ["set-canonical"],
  "canonical.conflicting": ["set-canonical"],
  "canonical.invalid": ["set-canonical"],
  "indexability.homepage-noindex": ["set-robots-meta"],
  "sitemap.noindex": ["set-robots-meta", "set-sitemap"],
  "sitemap.redirect": ["set-sitemap"],
  "sitemap.canonicalized": ["set-sitemap"],
  "sitemap.robots-blocked": ["set-sitemap"],
  "sitemap.error": ["set-sitemap"],
  "a11y.img-alt-missing": ["set-image-alt"],
  "links.broken-internal": ["replace-link"],
  "robots.homepage-blocked": ["set-robots-txt"],
  "robots.syntax": ["set-robots-txt"],
};

export interface SuggestionField { name: string; label: string; type: "text" | "textarea" | "url" }
export interface Suggestion {
  kind: PatchKind;
  path?: string;
  /** Plain description of the proposed change. */
  summary: string;
  /** Values already known from the evidence. */
  prefill: Record<string, string>;
  /** Values a person must provide. */
  fields: SuggestionField[];
}

export interface FindingLike { checkId: string; affectedUrls: string[]; evidence: Record<string, unknown> }
export interface SuggestContext {
  /** The website's URL; only URLs on its origin become page paths. */
  siteUrl: string;
  /** Indexable 200 pages of the latest crawl, for a generated sitemap. */
  indexableUrls?: string[];
  /** Kinds the site's adapter supports; others are left out. */
  supports?: readonly PatchKind[];
}

const MAX_PER_FINDING = 20;

function pathOf(url: string, origin: string): string | null {
  try {
    const u = new URL(url);
    return u.origin === origin && !u.search ? u.pathname : null;
  } catch { return null; }
}

export function suggestFor(f: FindingLike, ctx: SuggestContext): Suggestion[] {
  const origin = new URL(ctx.siteUrl).origin;
  const kinds = (FINDING_REMEDIATIONS[f.checkId] ?? []).filter((k) => !ctx.supports || ctx.supports.includes(k));
  const paths = f.affectedUrls.map((u) => pathOf(u, origin)).filter((p): p is string => !!p).slice(0, MAX_PER_FINDING);
  const ev = f.evidence ?? {};
  const out: Suggestion[] = [];
  for (const kind of kinds) {
    switch (kind) {
      case "set-title":
        for (const path of paths) out.push({ kind, path, summary: `Write a unique title for ${path}`, prefill: {}, fields: [{ name: "value", label: "New title", type: "text" }] });
        break;
      case "set-meta-description":
        for (const path of paths) out.push({ kind, path, summary: `Write a meta description for ${path}`, prefill: {}, fields: [{ name: "value", label: "New description", type: "textarea" }] });
        break;
      case "set-canonical":
        for (const path of paths) {
          let href = "";
          const c = typeof ev.canonical === "string" ? ev.canonical : null;
          if (f.checkId === "canonical.relative" && c) { try { href = new URL(c, `${origin}${path}`).toString(); } catch { /* leave empty */ } }
          if (f.checkId === "canonical.non-200" && typeof ev.redirectsTo === "string") href = ev.redirectsTo;
          if (f.checkId === "canonical.conflicting" || f.checkId === "canonical.invalid") href = `${origin}${path}`;
          out.push({ kind, path, summary: href ? `Set the canonical of ${path} to ${href}` : `Set the canonical URL of ${path}`, prefill: href ? { href } : {}, fields: href ? [] : [{ name: "href", label: "Canonical URL", type: "url" }] });
        }
        break;
      case "set-robots-meta":
        for (const path of paths) out.push({ kind, path, summary: `Allow indexing of ${path} (robots: index, follow)`, prefill: { value: "index, follow" }, fields: [] });
        break;
      case "set-sitemap":
        if (ctx.indexableUrls?.length && !out.some((s) => s.kind === "set-sitemap")) out.push({ kind, summary: `Replace sitemap.xml with the ${ctx.indexableUrls.length} indexable pages of the latest crawl`, prefill: { urls: ctx.indexableUrls.join("\n") }, fields: [] });
        break;
      case "set-image-alt": {
        const imgs = Array.isArray(ev.images) ? (ev.images as unknown[]).filter((s): s is string => typeof s === "string").slice(0, MAX_PER_FINDING) : [];
        for (const path of paths) for (const src of imgs) out.push({ kind, path, summary: `Describe the image ${src} on ${path}`, prefill: { src }, fields: [{ name: "alt", label: "Alt text (empty for a decorative image)", type: "text" }] });
        break;
      }
      case "replace-link": {
        const target = typeof ev.target === "string" ? ev.target : null;
        if (target) for (const path of paths) out.push({ kind, path, summary: `Replace the broken link to ${target} on ${path}`, prefill: { from: target }, fields: [{ name: "to", label: "New link", type: "url" }] });
        break;
      }
      case "set-robots-txt":
        if (!out.some((s) => s.kind === "set-robots-txt")) out.push({ kind, summary: "Replace robots.txt (review the proposed content)", prefill: { content: `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n` }, fields: [{ name: "content", label: "robots.txt", type: "textarea" }] });
        break;
      default:
        break;
    }
  }
  return out;
}
