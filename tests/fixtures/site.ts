/** A small, deliberately flawed website served on 127.0.0.1 for end-to-end crawler/audit tests. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const article = (topic: string, variant: string) => `
  <p>${topic} is a practical guide to running a resilient self-hosted crawler. It explains how robots rules,
  sitemaps and canonical tags interact, and how audit findings should always carry evidence that a reviewer
  can verify independently before anything changes on a production website.</p>
  <p>The second section covers scheduling, budgets and rate limits so that a crawl never overwhelms a small
  server, and shows how checkpoints let an interrupted crawl continue where it stopped without refetching
  every page from the beginning of the run.</p>
  <p>Finally it describes duplicate detection with shingles and MinHash, and why repeated navigation and footer
  text is excluded before pages are compared with each other. ${variant}</p>`;

const layout = (title: string, body: string, head = "") => `<!doctype html><html lang="en"><head><title>${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">${head}</head><body>
<nav><a href="/">Home</a> <a href="/about">About</a> <a href="/blog/a">Blog</a></nav>
<main>${body}</main>
<footer><p>Copyright Example Fixture Company. All rights reserved worldwide, including every footer word.</p></footer>
</body></html>`;

export function fixtureRoutes(origin: string): Record<string, { status: number; body?: string; headers?: Record<string, string> }> {
  const html = { "content-type": "text/html; charset=utf-8" };
  return {
    "/robots.txt": { status: 200, body: `User-agent: *\nDisallow: /private\nSitemap: ${origin}/sitemap.xml\n`, headers: { "content-type": "text/plain" } },
    "/sitemap.xml": { status: 200, headers: { "content-type": "application/xml" }, body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      ${["/", "/about", "/orphan", "/private/x", "/noindex", "/old"].map((p) => `<url><loc>${origin}${p}</loc></url>`).join("")}</urlset>` },
    "/": { status: 200, headers: html, body: layout("Home", `<h1>Fixture home</h1>${article("Home", "home variant unique words alpha")}
      <a href="/blog/a">A</a> <a href="/blog/b">B</a> <a href="/blog/c">C</a> <a href="/broken">Broken</a> <a href="/old">Old</a>
      <a href="/?utm_source=newsletter">Self</a> <a href="/redir1">Chain</a> <a href="/loop1">Loop</a> <a href="/noindex">NI</a>
      <a href="/private/x">Private</a> <a href="mailto:x@example.com">Mail</a>`, `<meta name="description" content="Fixture home page">`) },
    "/about": { status: 200, headers: html, body: layout("About", `<h1>About</h1><p>Short page.</p><img src="/logo.png">`) },
    "/blog/a": { status: 200, headers: html, body: layout("Blog", `<h1>A</h1>${article("Crawling", "Closing remark number one.")}`, `<script type="application/ld+json">{"@type": "Article", broken}</script>`) },
    "/blog/b": { status: 200, headers: html, body: layout("Blog", `<h1>B</h1>${article("Crawling", "Closing remark number two.")}`) },
    "/blog/c": { status: 200, headers: html, body: layout("Blog copy", `<h1>A</h1>${article("Crawling", "Closing remark number one.")}`, `<link rel="canonical" href="${origin}/blog/a">`) },
    "/old": { status: 301, headers: { location: "/about" } },
    "/redir1": { status: 302, headers: { location: "/redir2" } },
    "/redir2": { status: 301, headers: { location: "/about" } },
    "/loop1": { status: 301, headers: { location: "/loop2" } },
    "/loop2": { status: 301, headers: { location: "/loop1" } },
    "/orphan": { status: 200, headers: html, body: layout("Orphan", `<h1>Orphan</h1><p>Nobody links here.</p>`) },
    "/noindex": { status: 200, headers: html, body: layout("Hidden", `<h1>Hidden</h1>`, `<meta name="robots" content="noindex">`) },
    "/private/x": { status: 200, headers: html, body: layout("Private", "secret") },
  };
}

export type FixtureRoutes = Record<string, { status: number; body?: string; headers?: Record<string, string> }>;

export interface FixtureSite { origin: string; server: Server; hits: string[]; close: () => Promise<void> }

/** Serves `routes(origin)` on 127.0.0.1 with a random port; unknown paths get 404. */
export async function startRouteSite(routes: (origin: string) => FixtureRoutes): Promise<FixtureSite> {
  const hits: string[] = [];
  let origin = "";
  let table: FixtureRoutes = {};
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    hits.push(req.url ?? "/");
    const route = table[path];
    if (!route) {
      res.writeHead(404, { "content-type": "text/html" }).end("<html><body>Not found</body></html>");
      return;
    }
    res.writeHead(route.status, route.headers).end(route.body ?? "");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  table = routes(origin);
  return { origin, server, hits, close: () => new Promise((r) => server.close(() => r())) };
}

export function startFixtureSite(): Promise<FixtureSite> {
  return startRouteSite(fixtureRoutes);
}

export { layout as fixtureLayout };
