/**
 * Content Security Policy with a fresh nonce per request. Next.js reads the nonce from the
 * request's CSP header while rendering and puts it on its own scripts, so no inline script runs
 * without it. Every page is rendered per request (the root layout reads cookies), which nonces need.
 */
/** Cloudflare Turnstile's origin: its script and challenge iframe come from here. */
export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/** Pages that show the Turnstile widget when it is configured; only they get the extra CSP sources. */
export const TURNSTILE_PAGES = ["/login", "/forgot-password"];

export function buildCsp(nonce: string, dev = process.env.NODE_ENV === "development", opts: { turnstile?: boolean } = {}) {
  const ts = opts.turnstile ? ` ${TURNSTILE_ORIGIN}` : "";
  return [
    "default-src 'self'",
    // 'strict-dynamic' lets the nonce'd Next.js loader start the chunks it imports. React needs eval in dev only.
    // With Turnstile, its api.js is loaded with the nonce; the host is listed for browsers without 'strict-dynamic'.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${ts}${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'${dev ? " 'unsafe-inline'" : ""}`,
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${dev ? " ws:" : ""}`,
    ...(opts.turnstile ? [`frame-src ${TURNSTILE_ORIGIN}`] : []),
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    // Connecting Search Console redirects a form submission to Google's consent screen.
    "form-action 'self' https://accounts.google.com",
  ].join("; ");
}

/** For responses that are not HTML pages (API routes, files): nothing may load or run. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function newNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
