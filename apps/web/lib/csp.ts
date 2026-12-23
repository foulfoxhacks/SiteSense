/**
 * Content Security Policy with a fresh nonce per request. Next.js reads the nonce from the
 * request's CSP header while rendering and puts it on its own scripts, so no inline script runs
 * without it. Every page is rendered per request (the root layout reads cookies), which nonces need.
 */
export function buildCsp(nonce: string, dev = process.env.NODE_ENV === "development") {
  return [
    "default-src 'self'",
    // 'strict-dynamic' lets the nonce'd Next.js loader start the chunks it imports. React needs eval in dev only.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'${dev ? " 'unsafe-inline'" : ""}`,
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${dev ? " ws:" : ""}`,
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
