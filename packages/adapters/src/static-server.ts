/**
 * A small static file server for previews (Digital Twin) and tests. It binds to 127.0.0.1 only,
 * answers GET and HEAD, serves files through ConfinedFs (no traversal, no links, no dot files), has no
 * directory listings, never runs anything, and sends a sandbox CSP so pages cannot run scripts when
 * opened in a browser. Paths map to files the way the static adapter does.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ConfinedFs } from "./fs-safe";
import { staticCandidates } from "./static";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  json: "application/json", xml: "application/xml", txt: "text/plain; charset=utf-8", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff2: "font/woff2", webmanifest: "application/manifest+json",
};

export interface StaticServer { url: string; port: number; close(): Promise<void> }

export async function startStaticServer(root: string, opts: { port?: number } = {}): Promise<StaticServer> {
  const fs = await ConfinedFs.open(root);
  const server = http.createServer(async (req, res) => {
    const headers: Record<string, string> = { "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'self'; script-src 'none'", "cache-control": "no-store", "referrer-policy": "no-referrer" };
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { ...headers, allow: "GET, HEAD" }); return res.end(); }
    let raw: string, path: string;
    try { raw = new URL(req.url ?? "/", "http://x").pathname; path = decodeURIComponent(raw); } catch { res.writeHead(400, headers); return res.end(); }
    const segs = path.split("/").filter(Boolean);
    if (segs.some((s) => s.startsWith(".") || s === "node_modules")) { res.writeHead(404, headers); return res.end(); }
    const rel = segs.join("/");
    const candidates = rel && /\.[a-z0-9]+$/i.test(rel) && !/\.html?$/i.test(rel) ? [rel] : staticCandidates(raw);
    for (const c of candidates) {
      let body: Buffer | null = null;
      try { body = await fs.readBytes(c); } catch { body = null; }
      if (body) {
        const ext = c.split(".").pop()!.toLowerCase();
        res.writeHead(200, { ...headers, "content-type": TYPES[ext] ?? "application/octet-stream", "content-length": String(body.length) });
        return res.end(req.method === "HEAD" ? undefined : body);
      }
    }
    res.writeHead(404, { ...headers, "content-type": "text/html; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : "<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>");
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(opts.port ?? 0, "127.0.0.1", () => resolve()); });
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
