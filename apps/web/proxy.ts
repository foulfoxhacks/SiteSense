import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, newNonce, TURNSTILE_PAGES } from "./lib/csp";

/**
 * Runs for every page request: sets a Content Security Policy with a fresh nonce (Next.js applies
 * it to its scripts) and exposes the request path to server components (used for return-to links).
 */
export function proxy(req: NextRequest) {
  const nonce = newNonce();
  const turnstile = !!process.env.TURNSTILE_SITE_KEY && TURNSTILE_PAGES.includes(req.nextUrl.pathname);
  const csp = buildCsp(nonce, undefined, { turnstile });
  const h = new Headers(req.headers);
  h.set("x-pathname", req.nextUrl.pathname);
  h.set("x-nonce", nonce);
  h.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers: h } });
  res.headers.set("content-security-policy", csp);
  return res;
}

export const config = {
  matcher: [
    // Pages only: not API routes or build assets (they get API_CSP from next.config.ts).
    { source: "/((?!api/|_next/static|_next/image|favicon.ico).*)" },
  ],
};
