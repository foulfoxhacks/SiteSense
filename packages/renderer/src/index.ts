/**
 * Optional JavaScript rendering with Playwright's headless Chromium.
 *
 * The browser never touches the network itself. Every request it makes is intercepted:
 * - the page's own document is answered with the HTML the crawler already fetched (no second fetch);
 * - other http(s) requests are fetched by SiteSense through safeFetch, the crawler's SSRF guard
 *   (scheme check, private-address check on every redirect hop), and handed to the browser;
 * - navigations away from the page (JavaScript redirects, iframes), WebSockets, service workers,
 *   downloads, and methods other than GET, HEAD and POST are refused;
 * - images, media and fonts are skipped (they do not change the DOM);
 * - each page has a request cap, a byte cap and a time limit.
 *
 * Chromium is optional. When it is not installed, rendererStatus() says so and crawls run without it.
 * Install: PLAYWRIGHT_BROWSERS_PATH=<folder> npx playwright-core install --only-shell chromium
 */
import { safeFetch, UnsafeUrlError } from "@sitesense/core";
import type { Browser, Route } from "playwright-core";

export interface RendererOptions {
  /** Same opt-in as the crawler: allow private-network hosts (local development only). */
  allowPrivateNetwork?: boolean;
  /** Injectable DNS resolver (tests). */
  resolve?: (host: string) => Promise<string[]>;
  userAgent?: string;
  /** Time limit per page, including scripts and their requests. Default 15 s. */
  timeoutMs?: number;
  /** Requests per page that SiteSense fetches for the browser. Default 60. */
  maxRequests?: number;
  /** Bytes per page that SiteSense fetches for the browser. Default 8 MB. */
  maxBytes?: number;
}

export interface RenderResult {
  /** The DOM after scripts ran, or the original HTML when rendering failed. */
  html: string;
  ms: number;
  /** Requests SiteSense fetched for the browser. */
  requests: number;
  /** Requests refused by the SSRF guard or the rules above, with the reason. */
  blocked: Array<{ url: string; reason: string }>;
  /** True when the request or byte cap was reached. */
  truncated: boolean;
  error: string | null;
}

export interface Renderer {
  render(url: string, html: string): Promise<RenderResult>;
  close(): Promise<void>;
}

export class RendererUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RendererUnavailableError";
  }
}

const SKIPPED_TYPES = new Set(["image", "media", "font"]);
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

/** Whether rendering can run here: the package loads and a Chromium build is installed. Never downloads anything. */
export async function rendererStatus(): Promise<{ available: boolean; reason?: string; browserVersion?: string }> {
  let browser: Browser | null = null;
  try {
    browser = await launch();
    return { available: true, browserVersion: browser.version() };
  } catch (e) {
    return { available: false, reason: e instanceof RendererUnavailableError ? e.message : (e as Error).message.split("\n")[0] };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

async function launch(): Promise<Browser> {
  let chromium: typeof import("playwright-core").chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch {
    throw new RendererUnavailableError("The playwright-core package is not installed");
  }
  try {
    return await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage", "--disable-background-networking", "--disable-sync", "--no-first-run"] });
  } catch (e) {
    const msg = (e as Error).message;
    if (/Executable doesn't exist|install/i.test(msg)) throw new RendererUnavailableError("Chromium for Playwright is not installed (see docs/rendering.md)");
    throw new RendererUnavailableError(`Chromium could not start: ${msg.split("\n")[0]}`);
  }
}

async function readCapped(res: Response, limit: number): Promise<{ body: Buffer; capped: boolean }> {
  if (!res.body) return { body: Buffer.alloc(0), capped: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return { body: Buffer.concat(chunks), capped: true };
    }
    chunks.push(value);
  }
  return { body: Buffer.concat(chunks), capped: false };
}

/** Starts one headless browser; each render() uses a fresh, isolated browser context. */
export async function createRenderer(o: RendererOptions = {}): Promise<Renderer> {
  const browser = await launch();
  const timeoutMs = o.timeoutMs ?? 15_000;
  const maxRequests = o.maxRequests ?? 60;
  const maxBytes = o.maxBytes ?? 8 * 1024 * 1024;

  async function render(url: string, html: string): Promise<RenderResult> {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    const result: RenderResult = { html, ms: 0, requests: 0, blocked: [], truncated: false, error: null };
    let bytes = 0;
    let documentServed = false;
    const context = await browser.newContext({
      javaScriptEnabled: true, serviceWorkers: "block", acceptDownloads: false, userAgent: o.userAgent, bypassCSP: false,
    });
    try {
      await context.routeWebSocket(/.*/, (ws) => { result.blocked.push({ url: ws.url(), reason: "WebSocket" }); void ws.close(); });
      await context.route("**/*", async (route: Route) => {
        const req = route.request();
        const target = req.url();
        const refuse = async (reason: string) => { result.blocked.push({ url: target, reason }); await route.abort("blockedbyclient").catch(() => undefined); };
        if (req.isNavigationRequest()) {
          if (!documentServed && target === url && req.frame().parentFrame() === null) {
            documentServed = true;
            await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
            return;
          }
          // A 204 answer keeps the current document (aborting would replace it with an error page).
          result.blocked.push({ url: target, reason: "Navigation away from the page" });
          await route.fulfill({ status: 204, body: "" }).catch(() => undefined);
          return;
        }
        if (SKIPPED_TYPES.has(req.resourceType())) { await route.abort("aborted").catch(() => undefined); return; }
        const method = req.method();
        if (method !== "GET" && method !== "HEAD" && method !== "POST") return refuse(`Method ${method}`);
        if (result.requests >= maxRequests || bytes >= maxBytes) { result.truncated = true; return refuse("Request budget for this page used up"); }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return refuse("Time limit for this page reached");
        result.requests++;
        try {
          const headers = Object.fromEntries(Object.entries(req.headers()).filter(([k]) => !k.startsWith(":") && k !== "cookie" && k !== "host"));
          const r = await safeFetch(target, {
            allowPrivateNetwork: o.allowPrivateNetwork, resolve: o.resolve, method, headers, body: req.postData() ?? undefined,
            timeoutMs: Math.min(remaining, 10_000), maxRedirects: 5,
          });
          const { body, capped } = await readCapped(r.response, maxBytes - bytes);
          bytes += body.byteLength;
          if (capped) result.truncated = true;
          const resHeaders: Record<string, string> = {};
          r.response.headers.forEach((v, k) => { if (!DROP_RESPONSE_HEADERS.has(k)) resHeaders[k] = v; });
          await route.fulfill({ status: r.response.status, headers: resHeaders, body });
        } catch (e) {
          if (e instanceof UnsafeUrlError) return refuse(`Blocked: ${e.message}`);
          await route.abort("failed").catch(() => undefined);
        }
      });
      const page = await context.newPage();
      page.on("dialog", (d) => void d.dismiss().catch(() => undefined));
      await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
      const idle = Math.min(3_000, deadline - Date.now());
      if (idle > 0) await page.waitForLoadState("networkidle", { timeout: idle }).catch(() => undefined);
      result.html = await page.content();
    } catch (e) {
      result.error = (e as Error).message.split("\n")[0]!.slice(0, 300);
      result.html = html;
    } finally {
      await context.close().catch(() => undefined);
      result.ms = Date.now() - t0;
    }
    return result;
  }

  return { render, close: () => browser.close() };
}
