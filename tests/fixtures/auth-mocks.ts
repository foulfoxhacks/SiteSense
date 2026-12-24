/**
 * Local stand-ins for the services SiteSense's sign-in talks to, for tests. Nothing here talks to
 * Google, GitHub or Cloudflare.
 *
 * - startOAuthMock(): one HTTP server playing GitHub (token endpoint, /user, /user/emails) and Google
 *   (token endpoint returning an id_token). Better Auth has these providers' URLs built in, so
 *   routeProvidersTo() wraps global fetch and sends requests for those hosts to the mock instead.
 * - startTurnstileMock(): Cloudflare's siteverify endpoint (passes token "pass", fails anything else)
 *   recording each request's remoteip.
 * - AuthClient: drives /api/auth/* through SiteSense's request handler with a cookie jar, like a browser.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Auth } from "@sitesense/auth";
import { handleAuthRequest } from "@sitesense/auth";
import type { Db } from "@sitesense/database";

export interface OAuthIdentity { id: string; email: string; verified: boolean; name?: string }

export interface OAuthMock {
  origin: string;
  /** Identity the next authorization code maps to, per provider. */
  next: { github?: OAuthIdentity; google?: OAuthIdentity };
  log: Array<{ method: string; host: string; path: string; body: string }>;
  close(): Promise<void>;
}

const PROVIDER_HOSTS = new Set(["github.com", "api.github.com", "oauth2.googleapis.com", "www.googleapis.com", "openidconnect.googleapis.com"]);

function b64url(s: string) {
  return Buffer.from(s).toString("base64url");
}

export async function startOAuthMock(): Promise<OAuthMock> {
  const codes = new Map<string, { provider: "github" | "google"; who: OAuthIdentity }>();
  const tokens = new Map<string, OAuthIdentity>();
  const mock: OAuthMock = { origin: "", next: {}, log: [], close: async () => undefined };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      const host = String(req.headers["x-original-host"] ?? "");
      mock.log.push({ method: req.method ?? "", host, path: url.pathname, body });
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const form = new URLSearchParams(body.startsWith("{") ? "" : body);
      if (host === "github.com" && url.pathname === "/login/oauth/access_token") {
        const c = codes.get(form.get("code") ?? "");
        if (!c || c.provider !== "github") return send(200, { error: "bad_verification_code" });
        codes.delete(form.get("code")!);
        const token = `gho_${Math.random().toString(36).slice(2)}`;
        tokens.set(token, c.who);
        return send(200, { access_token: token, token_type: "bearer", scope: "read:user,user:email" });
      }
      if (host === "api.github.com") {
        const who = tokens.get(String(req.headers.authorization ?? "").replace(/^Bearer /i, ""));
        if (!who) return send(401, { message: "Bad credentials" });
        if (url.pathname === "/user") return send(200, { id: Number(who.id), login: `user${who.id}`, name: who.name ?? "GitHub User", email: null, avatar_url: null });
        if (url.pathname === "/user/emails") return send(200, [{ email: who.email, primary: true, verified: who.verified, visibility: "private" }]);
      }
      if (host === "oauth2.googleapis.com" && url.pathname === "/token") {
        const c = codes.get(form.get("code") ?? "");
        if (!c || c.provider !== "google") return send(400, { error: "invalid_grant" });
        codes.delete(form.get("code")!);
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: "https://accounts.google.com", aud: form.get("client_id"), sub: c.who.id, email: c.who.email, email_verified: c.who.verified, name: c.who.name ?? "Google User", iat: now, exp: now + 3600 };
        const idToken = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}.c2lnbmF0dXJl`;
        return send(200, { access_token: `ya29.${Math.random().toString(36).slice(2)}`, expires_in: 3599, token_type: "Bearer", scope: "openid email profile", id_token: idToken });
      }
      send(404, { error: "not found", host, path: url.pathname });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  mock.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock.close = () => new Promise<void>((r) => server.close(() => r()));
  // Authorization codes are issued by the test (the "user" approving at the provider).
  (mock as OAuthMock & { issue: (p: "github" | "google") => string }).issue = (p) => {
    const who = mock.next[p];
    if (!who) throw new Error(`no identity queued for ${p}`);
    const code = `code-${Math.random().toString(36).slice(2)}`;
    codes.set(code, { provider: p, who });
    return code;
  };
  return mock;
}

export function issueCode(mock: OAuthMock, provider: "github" | "google"): string {
  return (mock as OAuthMock & { issue: (p: "github" | "google") => string }).issue(provider);
}

/** Sends fetches for GitHub's and Google's OAuth hosts to the mock. Returns a function that undoes it. */
export function routeProvidersTo(mock: OAuthMock): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (!PROVIDER_HOSTS.has(u.hostname)) return original(input, init);
    const headers = new Headers(req.headers);
    headers.set("x-original-host", u.hostname);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
    return original(`${mock.origin}${u.pathname}${u.search}`, { method: req.method, headers, body, redirect: "manual" });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

export interface TurnstileMock { url: string; requests: Array<{ secret: string; response: string; remoteip?: string }>; close(): Promise<void> }

/** Cloudflare siteverify: token "pass" succeeds (action sitesense-login, hostname localhost); see below for the others. */
export async function startTurnstileMock(): Promise<TurnstileMock> {
  const requests: TurnstileMock["requests"] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const p = JSON.parse(body || "{}") as { secret: string; response: string; remoteip?: string };
      requests.push(p);
      // "pass": a token from SiteSense's widget on localhost. "other-action" / "other-host": a valid token
      // minted by a different widget action or on a different site.
      const solved = { pass: ["sitesense-login", "localhost"], "other-action": ["contact", "localhost"], "other-host": ["sitesense-login", "attacker.example"] }[p.response];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(solved ? { success: true, action: solved[0], hostname: solved[1], challenge_ts: new Date().toISOString(), "error-codes": [] } : { success: false, "error-codes": ["invalid-input-response"] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/turnstile/v0/siteverify`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A browser stand-in: sends requests to /api/auth/* through handleAuthRequest and keeps cookies. */
export class AuthClient {
  cookies = new Map<string, string>();
  constructor(private auth: Auth, private db: Db, public baseURL = "http://localhost:3000", public forwardedFor = "203.0.113.10") {}

  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  store(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i).trim();
      const value = pair!.slice(i + 1).trim();
      const expired = attrs.some((a) => /max-age=0\b/i.test(a.trim())) || value === "";
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; res: Response }> {
    const h = new Headers({ origin: this.baseURL, "x-forwarded-for": this.forwardedFor, ...headers });
    if (this.cookies.size) h.set("cookie", this.cookieHeader());
    if (body !== undefined) h.set("content-type", "application/json");
    const res = await handleAuthRequest(this.auth, this.db, new Request(`${this.baseURL}/api/auth${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    this.store(res);
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json, res };
  }

  post(path: string, body: unknown = {}, headers?: Record<string, string>) {
    return this.request("POST", path, body, headers);
  }

  get(path: string, headers?: Record<string, string>) {
    return this.request("GET", path, undefined, headers);
  }

  /** The signed-in user's id, or null. */
  async whoami(): Promise<string | null> {
    const r = await this.get("/get-session");
    return r.json?.user?.id ?? null;
  }
}
