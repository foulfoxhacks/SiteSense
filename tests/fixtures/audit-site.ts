/** A fixture site with planted indexability, hreflang and structured-data defects (SiteAudit expansion tests). */
import { fixtureLayout as layout, startRouteSite, type FixtureRoutes } from "./site";

const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const alt = (o: string, pairs: Array<[string, string]>) => pairs.map(([l, h]) => `<link rel="alternate" hreflang="${l}" href="${o}${h}">`).join("");
const canon = (o: string, path: string) => `<link rel="canonical" href="${path.startsWith("http") ? path : o + path}">`;

export function auditRoutes(o: string): FixtureRoutes {
  const html = { "content-type": "text/html; charset=utf-8" };
  const page = (title: string, head = "", body = `<h1>${title}</h1><p>Body of ${title}.</p>`, headers: Record<string, string> = {}) =>
    ({ status: 200, headers: { ...html, ...headers }, body: layout(title, body, head) });
  const links = ["/canon-src", "/canon-mid", "/canon-final", "/canon-redirect", "/canon-blocked", "/canon-noindex", "/hdr-noindex", "/loop-a", "/loop-b", "/cross",
    "/scoped", "/de", "/de-alt", "/uk", "/fr", "/es-old", "/nl", "/none", "/schema", "/schema-ok", "/qa"];
  return {
    "/robots.txt": { status: 200, headers: { "content-type": "text/plain" }, body: `User-agent: *\nDisallow: /blocked\nSitemap: ${o}/sitemap.xml\n` },
    "/sitemap.xml": { status: 200, headers: { "content-type": "application/xml" }, body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/", "/canon-src", "/none", "/scoped", "/canon-final"].map((p) => `<url><loc>${o}${p}</loc></url>`).join("")}</urlset>` },
    "/": page("Home", alt(o, [["en", "/"], ["de", "/de"], ["en-UK", "/uk"], ["fr", "/fr"], ["es", "/es-old"]]), `<h1>Home</h1>${links.map((l) => `<a href="${l}">${l}</a>`).join(" ")}`),
    // Canonicals
    "/canon-src": page("Canon source", canon(o, "/canon-mid")),
    "/canon-mid": page("Canon middle", canon(o, "/canon-final")),
    "/canon-final": page("Canon final", canon(o, "/canon-final")),
    "/canon-redirect": page("Canon redirect", canon(o, "/moved")),
    "/moved": { status: 301, headers: { location: "/canon-final" } },
    "/canon-blocked": page("Canon blocked", canon(o, "/blocked/x")),
    "/blocked/x": page("Blocked"),
    "/canon-noindex": page("Canon noindex", canon(o, "/none")),
    "/none": page("None", `<meta name="robots" content="none">`),
    "/hdr-noindex": page("Header noindex", canon(o, "/canon-final"), undefined, { "x-robots-tag": "noindex" }),
    "/loop-a": page("Loop A", canon(o, "/loop-b")),
    "/loop-b": page("Loop B", canon(o, "/loop-a")),
    "/cross": page("Cross", canon(o, "https://syndication.example/cross")),
    // A directive scoped to another crawler does not apply to Googlebot.
    "/scoped": page("Scoped", "", undefined, { "x-robots-tag": "otherbot: noindex" }),
    // hreflang
    "/de": page("DE", alt(o, [["en", "/"], ["de", "/de"], ["de", "/de-alt"], ["x-default", "/"]])),
    "/de-alt": page("DE alt"),
    "/uk": page("UK", alt(o, [["en_GB", "/uk"]])),
    "/fr": page("FR", `<meta name="robots" content="noindex">`),
    "/es-old": { status: 301, headers: { location: "/es" } },
    "/es": page("ES"),
    "/nl": page("NL", alt(o, [["en", "/"]])),
    // Structured data
    "/schema": page("Schema", [
      ld({ "@context": "https://schema.org", "@type": "Product", name: "Widget" }),
      ld({ "@context": "https://schema.org", "@type": "product", name: "Lower" }),
      ld({ "@type": "Organisation", name: "No context" }),
      ld({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home" },
        { "@type": "ListItem", position: 3, name: "Here" },
      ] }),
      ld({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: [
        { "@type": "Question", name: "Without answer?" },
        { "@type": "Question", name: "Empty answer?", acceptedAnswer: { "@type": "Answer" } },
      ] }),
      ld({ "@context": "https://schema.org", "@type": "Article", headline: "H", image: "/i.png", author: { "@type": "Person", name: "A" }, datePublished: "23/12/2026" }),
    ].join("")),
    "/schema-ok": page("Schema OK", ld({ "@context": "https://schema.org", "@graph": [
      { "@type": "https://schema.org/WebPage", name: "OK" },
      { "@type": "Product", name: "Widget", image: "/w.png", description: "A widget", offers: { "@type": "Offer", price: "9.99", priceCurrency: "EUR", availability: "https://schema.org/InStock" } },
      { "@type": "Organization", name: "Org", url: `${o}/`, logo: `${o}/logo.png` },
      { "@type": "BreadcrumbList", itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: `${o}/` },
        { "@type": "ListItem", position: 2, name: "OK" },
      ] },
      { "@type": "Article", headline: "H", image: "/i.png", author: { "@type": "Person", name: "A" }, datePublished: "2026-12-23T09:30:00+01:00" },
    ] })),
    // A Question outside an FAQPage (Q&A page) is not held to the FAQ rule.
    "/qa": page("QA", ld({ "@context": "https://schema.org", "@type": "QAPage", mainEntity: { "@type": "Question", name: "How?", answerCount: 0 } })),
  };
}

export const startAuditSite = () => startRouteSite(auditRoutes);
