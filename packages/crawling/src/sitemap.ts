/** XML sitemap parsing (urlset and sitemapindex) and generation. */
import * as cheerio from "cheerio";

export interface SitemapEntry {
  loc: string;
  lastmod?: string;
}

export interface ParsedSitemap {
  kind: "urlset" | "index" | "invalid";
  entries: SitemapEntry[];
  errors: string[];
}

export function parseSitemap(xml: string): ParsedSitemap {
  const $ = cheerio.load(xml, { xml: true });
  const errors: string[] = [];
  const read = (sel: string) =>
    $(sel)
      .map((_, el) => {
        const loc = $(el).children("loc").first().text().trim();
        const lastmod = $(el).children("lastmod").first().text().trim() || undefined;
        return loc ? { loc, lastmod } : null;
      })
      .get()
      .filter(Boolean) as SitemapEntry[];
  if ($("sitemapindex").length) return { kind: "index", entries: read("sitemapindex > sitemap"), errors };
  if ($("urlset").length) {
    const entries = read("urlset > url");
    if (entries.length > 50000) errors.push(`Sitemap has ${entries.length} URLs; the protocol limit is 50,000`);
    return { kind: "urlset", entries, errors };
  }
  return { kind: "invalid", entries: [], errors: ["Document is neither <urlset> nor <sitemapindex>"] };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function generateSitemap(entries: SitemapEntry[]): string {
  const body = entries
    .map((e) => `  <url><loc>${esc(e.loc)}</loc>${e.lastmod ? `<lastmod>${esc(e.lastmod)}</lastmod>` : ""}</url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}
