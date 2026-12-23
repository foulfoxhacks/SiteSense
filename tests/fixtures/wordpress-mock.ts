/**
 * A local stand-in for one WordPress site, following the REST API handbook (developer.wordpress.org):
 * the index at /wp-json/ (namespaces), /wp/v2/users/me?context=edit (capabilities), /wp/v2/settings,
 * /wp/v2/pages and /wp/v2/posts (slug filter, context=edit with content.raw and registered meta),
 * POST updates, Application Password Basic auth (401 rest_not_logged_in / incorrect_password), and
 * `yoast_head_json` when the Yoast namespace is on. It also serves the public HTML of each page, so
 * the site can be crawled. Nothing here talks to a real WordPress install.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export const WP_USER = "editor";
export const WP_APP_PASSWORD = "abcd EFGH ijkl MNOP qrst UVWX";

export interface WpMockItem {
  id: number; type: "page" | "post"; slug: string; path: string; title: string; content: string;
  /** Registered (REST-exposed) meta. Keys absent here are "not registered". */
  meta: Record<string, string>;
}

export interface WordPressMock {
  origin: string;
  seo: "yoast" | "rankmath" | null;
  items: WpMockItem[];
  frontPage: number | null;
  /** Forced responses for the next requests to /wp-json (fault injection). */
  script: Array<{ status: number; body?: unknown; headers?: Record<string, string>; method?: string }>;
  log: Array<{ method: string; path: string; auth: string | null; body: unknown }>;
  close(): Promise<void>;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function defaultWpItems(): WpMockItem[] {
  return [
    { id: 5, type: "page", slug: "home", path: "/", title: "Home", content: "<!-- wp:paragraph -->\n<p>Welcome to the fixture site. <a href=\"/about/\">About</a></p>\n<!-- /wp:paragraph -->", meta: { _yoast_wpseo_title: "", _yoast_wpseo_metadesc: "", _yoast_wpseo_canonical: "", "_yoast_wpseo_meta-robots-noindex": "0" } },
    { id: 2, type: "page", slug: "about", path: "/about/", title: "About us", content: "<!-- wp:image {\"id\":7} -->\n<figure class=\"wp-block-image\"><img src=\"/wp-content/uploads/team.jpg\" class=\"wp-image-7\"/></figure>\n<!-- /wp:image -->\n\n<!-- wp:paragraph -->\n<p>We build things. See <a href=\"/old-services/\">our services</a> and <a href=\"/\">home</a>.</p>\n<!-- /wp:paragraph -->", meta: { _yoast_wpseo_title: "", _yoast_wpseo_metadesc: "", _yoast_wpseo_canonical: "", "_yoast_wpseo_meta-robots-noindex": "1", "_yoast_wpseo_meta-robots-nofollow": "0" } },
    { id: 3, type: "page", slug: "contact", path: "/contact/", title: "Contact", content: "<p>Write to us.</p>", meta: {} },
    { id: 10, type: "post", slug: "hello-world", path: "/2026/01/hello-world/", title: "Hello world", content: "<p>First post. <a href=\"/about/\">About</a></p>", meta: { _yoast_wpseo_metadesc: "" } },
  ];
}

export async function startWordPressMock(opts: { seo?: "yoast" | "rankmath" | null } = {}): Promise<WordPressMock> {
  const mock = { seo: opts.seo === undefined ? "yoast" as const : opts.seo, items: defaultWpItems(), frontPage: 5 as number | null, script: [] as WordPressMock["script"], log: [] as WordPressMock["log"] };
  let origin = "";
  const goodAuth = `Basic ${Buffer.from(`${WP_USER}:${WP_APP_PASSWORD}`).toString("base64")}`;
  const link = (i: WpMockItem) => `${origin}${i.path}`;
  const head = (i: WpMockItem) => {
    const title = i.meta._yoast_wpseo_title || `${i.title} – Fixture`;
    const desc = i.meta._yoast_wpseo_metadesc || "";
    const canonical = i.meta._yoast_wpseo_canonical || link(i);
    const robots = i.meta["_yoast_wpseo_meta-robots-noindex"] === "1" ? "noindex" : "index";
    return { title, description: desc, canonical, robots: { index: robots, follow: i.meta["_yoast_wpseo_meta-robots-nofollow"] === "1" ? "nofollow" : "follow" } };
  };
  const json = (i: WpMockItem, edit: boolean) => ({
    id: i.id, type: i.type, slug: i.slug, link: link(i), status: "publish",
    title: edit ? { raw: i.title, rendered: i.title } : { rendered: i.title },
    content: edit ? { raw: i.content, rendered: i.content, protected: false } : { rendered: i.content, protected: false },
    meta: { ...i.meta },
    ...(mock.seo === "yoast" ? { yoast_head_json: head(i) } : {}),
  });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> | null = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, b?: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json; charset=UTF-8", ...headers }); res.end(b === undefined ? "" : JSON.stringify(b)); };
    const method = req.method ?? "GET";

    if (!url.pathname.startsWith("/wp-json")) {
      // Public site.
      if (url.pathname === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("User-agent: *\nDisallow: /wp-admin/\n"); }
      const i = mock.items.find((x) => x.path === url.pathname);
      if (!i) { res.writeHead(404, { "content-type": "text/html" }); return res.end("<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>"); }
      const h = head(i);
      res.writeHead(200, { "content-type": "text/html; charset=UTF-8" });
      return res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(h.title)}</title>${h.description ? `<meta name="description" content="${esc(h.description)}">` : ""}<meta name="robots" content="${h.robots.index}, ${h.robots.follow}"><link rel="canonical" href="${esc(h.canonical)}"></head><body><main><h1>${esc(i.title)}</h1>${i.content}</main></body></html>`);
    }

    const route = url.pathname.slice("/wp-json".length) || "/";
    mock.log.push({ method, path: route + url.search, auth: req.headers.authorization ?? null, body });
    const next = mock.script.find((s) => !s.method || s.method === method);
    if (next) { mock.script.splice(mock.script.indexOf(next), 1); return send(next.status, next.body, next.headers); }

    if (route === "/" && method === "GET") {
      const ns = ["oembed/1.0", "wp/v2", "wp-site-health/v1", ...(mock.seo === "yoast" ? ["yoast/v1"] : mock.seo === "rankmath" ? ["rankmath/v1"] : [])];
      return send(200, { name: "Fixture WP", description: "", url: origin, home: origin, namespaces: ns, authentication: { "application-passwords": { endpoints: { authorization: `${origin}/wp-admin/authorize-application.php` } } } });
    }
    const authed = req.headers.authorization === goodAuth;
    if (req.headers.authorization && !authed) return send(401, { code: "incorrect_password", message: "The provided password is an invalid application password.", data: { status: 401 } });
    const needsAuth = method !== "GET" || url.searchParams.get("context") === "edit" || route === "/wp/v2/settings" || route === "/wp/v2/users/me";
    if (needsAuth && !authed) return send(401, { code: "rest_not_logged_in", message: "You are not currently logged in.", data: { status: 401 } });

    if (route === "/wp/v2/users/me") return send(200, { id: 1, name: "Fixture Editor", slug: WP_USER, capabilities: { edit_pages: true, edit_posts: true, edit_others_pages: true, manage_options: true } });
    if (route === "/wp/v2/settings") return send(200, { title: "Fixture WP", show_on_front: mock.frontPage ? "page" : "posts", page_on_front: mock.frontPage ?? 0 });

    const m = /^\/wp\/v2\/(pages|posts)(?:\/(\d+))?$/.exec(route);
    if (m) {
      const type = m[1] === "pages" ? "page" : "post";
      const edit = url.searchParams.get("context") === "edit";
      if (!m[2]) {
        if (method !== "GET") return send(405, { code: "rest_no_route", message: "No route was found matching the URL and request method.", data: { status: 404 } });
        const slug = url.searchParams.get("slug");
        return send(200, mock.items.filter((i) => i.type === type && (!slug || i.slug === slug)).map((i) => json(i, edit)));
      }
      const item = mock.items.find((i) => i.type === type && i.id === Number(m[2]));
      if (!item) return send(404, { code: "rest_post_invalid_id", message: "Invalid post ID.", data: { status: 404 } });
      if (method === "GET") return send(200, json(item, edit));
      if (method === "POST" || method === "PUT") {
        if (body && typeof body.content === "string") item.content = body.content;
        if (body && body.meta && typeof body.meta === "object") {
          for (const [k, v] of Object.entries(body.meta as Record<string, unknown>)) {
            if (!(k in item.meta)) return send(400, { code: "rest_invalid_param", message: `Invalid parameter(s): meta`, data: { status: 400, params: { meta: `${k} is not a registered meta key.` } } });
            item.meta[k] = String(v);
          }
        }
        return send(200, json(item, true));
      }
    }
    send(404, { code: "rest_no_route", message: "No route was found matching the URL and request method.", data: { status: 404 } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(mock, { origin, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
}
