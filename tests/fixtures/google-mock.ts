/**
 * A local stand-in for Google's OAuth 2.0 server and the Search Console API, for tests only.
 * It follows the documented shapes:
 *  - https://developers.google.com/identity/protocols/oauth2/web-server (and native-app, for PKCE)
 *  - https://developers.google.com/webmaster-tools/v1/sites/list
 *  - https://developers.google.com/webmaster-tools/v1/searchanalytics/query
 *  - https://developers.google.com/webmaster-tools/limits (quota errors)
 * It is strict where SiteSense could get things wrong: PKCE S256, single-use codes, exact redirect
 * URIs, client authentication, Bearer tokens, rowLimit bounds and paging. Error bodies follow RFC 6749
 * for the token endpoint and Google's JSON error format for the API.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

export interface MockRow { date: string; query: string; page: string; clicks: number; impressions: number; ctr: number; position: number }

export interface GoogleMock {
  origin: string;
  endpoints: { authorize: string; token: string; revoke: string; api: string };
  client: { clientId: string; clientSecret: string };
  /** Properties and permissions the signed-in account has. */
  sites: Array<{ siteUrl: string; permissionLevel: string }>;
  /** Search Analytics data per property. */
  data: Record<string, MockRow[]>;
  /** Scope the "user" grants on the consent screen; default: what was asked. */
  grantScope: string | null;
  omitRefreshToken: boolean;
  accessTokenLifetimeSec: number;
  /** Answer the next N Search Analytics queries with a quota error. */
  quotaErrors: number;
  /** What happened, for assertions. */
  log: { tokenRequests: Array<Record<string, string>>; apiRequests: Array<{ at: number; path: string; body: unknown; auth: string }>; revoked: string[]; authorizeQueries: URLSearchParams[] };
  /** Simulates the user removing access at myaccount.google.com: refresh and access tokens stop working. */
  revokeAll(): void;
  /** Follows the consent screen: returns the redirect URL Google would send the browser to. */
  consent(authorizationUrl: string): Promise<URL>;
  close(): Promise<void>;
}

const token = (p: string) => `${p}${randomBytes(18).toString("base64url")}`;

export async function startGoogleMock(): Promise<GoogleMock> {
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; scope: string; used: boolean }>();
  const refresh = new Map<string, { scope: string; revoked: boolean }>();
  const access = new Map<string, { refreshToken: string; expiresAt: number }>();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
  };
  const oauthError = (res: ServerResponse, status: number, error: string, description: string) => json(res, status, { error, error_description: description });
  const apiError = (res: ServerResponse, code: number, status: string, message: string, reason: string) =>
    json(res, code, { error: { code, message, status, errors: [{ message, domain: "global", reason }] } });
  const readBody = (req: IncomingMessage) => new Promise<string>((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => resolve(b)); });

  const mock = {
    sites: [] as GoogleMock["sites"],
    data: {} as GoogleMock["data"],
    grantScope: null as string | null,
    omitRefreshToken: false,
    accessTokenLifetimeSec: 3599,
    quotaErrors: 0,
    log: { tokenRequests: [], apiRequests: [], revoked: [], authorizeQueries: [] } as GoogleMock["log"],
    client: { clientId: "mock-client-id.apps.googleusercontent.com", clientSecret: "mock-client-secret" },
  };

  const validAccess = (req: IncomingMessage) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    const a = m ? access.get(m[1]!) : undefined;
    if (!a || a.expiresAt < Date.now() || refresh.get(a.refreshToken)?.revoked) return null;
    return a;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const body = await readBody(req);

    if (req.method === "GET" && url.pathname === "/o/oauth2/v2/auth") {
      const q = url.searchParams;
      mock.log.authorizeQueries.push(q);
      const redirectUri = q.get("redirect_uri") ?? "";
      if (q.get("client_id") !== mock.client.clientId) return oauthError(res, 400, "invalid_client", "The OAuth client was not found.");
      if (q.get("response_type") !== "code") return oauthError(res, 400, "unsupported_response_type", "response_type must be code");
      if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q.get("code_challenge") ?? "")) return oauthError(res, 400, "invalid_request", "S256 code_challenge required by this mock");
      const code = token("4/0A");
      codes.set(code, { clientId: q.get("client_id")!, redirectUri, challenge: q.get("code_challenge")!, scope: mock.grantScope ?? q.get("scope") ?? "", used: false });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") ?? "");
      back.searchParams.set("scope", mock.grantScope ?? q.get("scope") ?? "");
      res.writeHead(302, { location: back.toString() }).end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/token") {
      if (!/application\/x-www-form-urlencoded/.test(req.headers["content-type"] ?? "")) return oauthError(res, 400, "invalid_request", "form encoding required");
      const f = Object.fromEntries(new URLSearchParams(body));
      mock.log.tokenRequests.push(f);
      if (f.client_id !== mock.client.clientId || f.client_secret !== mock.client.clientSecret) return oauthError(res, 401, "invalid_client", "Unauthorized");
      if (f.grant_type === "authorization_code") {
        const c = codes.get(f.code ?? "");
        if (!c || c.used) return oauthError(res, 400, "invalid_grant", "Malformed auth code.");
        c.used = true;
        if (c.redirectUri !== f.redirect_uri) return oauthError(res, 400, "redirect_uri_mismatch", "Bad Request");
        const challenge = createHash("sha256").update(f.code_verifier ?? "", "ascii").digest("base64url");
        if (!f.code_verifier || challenge !== c.challenge) return oauthError(res, 400, "invalid_grant", "Invalid code verifier.");
        const r = token("1//0g");
        const a = token("ya29.");
        refresh.set(r, { scope: c.scope, revoked: false });
        access.set(a, { refreshToken: r, expiresAt: Date.now() + mock.accessTokenLifetimeSec * 1000 });
        return json(res, 200, { access_token: a, expires_in: mock.accessTokenLifetimeSec, ...(mock.omitRefreshToken ? {} : { refresh_token: r }), scope: c.scope, token_type: "Bearer" });
      }
      if (f.grant_type === "refresh_token") {
        const r = refresh.get(f.refresh_token ?? "");
        if (!r || r.revoked) return oauthError(res, 400, "invalid_grant", "Token has been expired or revoked.");
        const a = token("ya29.");
        access.set(a, { refreshToken: f.refresh_token!, expiresAt: Date.now() + mock.accessTokenLifetimeSec * 1000 });
        return json(res, 200, { access_token: a, expires_in: mock.accessTokenLifetimeSec, scope: r.scope, token_type: "Bearer" });
      }
      return oauthError(res, 400, "unsupported_grant_type", "Invalid grant_type");
    }

    if (req.method === "POST" && url.pathname === "/revoke") {
      const t = new URLSearchParams(body).get("token") ?? url.searchParams.get("token") ?? "";
      const r = refresh.get(t) ?? (access.get(t) ? refresh.get(access.get(t)!.refreshToken) : undefined);
      if (!r || r.revoked) return oauthError(res, 400, "invalid_token", "Token expired or revoked");
      r.revoked = true;
      mock.log.revoked.push(t);
      return json(res, 200, {});
    }

    if (url.pathname.startsWith("/webmasters/v3/")) {
      const a = validAccess(req);
      mock.log.apiRequests.push({ at: Date.now(), path: url.pathname, body: body ? JSON.parse(body) : null, auth: req.headers.authorization ?? "" });
      if (!a) return apiError(res, 401, "UNAUTHENTICATED", "Request had invalid authentication credentials.", "authError");
      if (req.method === "GET" && url.pathname === "/webmasters/v3/sites") return json(res, 200, mock.sites.length ? { siteEntry: mock.sites } : {});
      const m = /^\/webmasters\/v3\/sites\/([^/]+)\/searchAnalytics\/query$/.exec(url.pathname);
      if (req.method === "POST" && m) {
        const siteUrl = decodeURIComponent(m[1]!);
        const site = mock.sites.find((s) => s.siteUrl === siteUrl);
        if (!site || site.permissionLevel === "siteUnverifiedUser") return apiError(res, 403, "PERMISSION_DENIED", `User does not have sufficient permission for site '${siteUrl}'.`, "forbidden");
        if (mock.quotaErrors > 0) { mock.quotaErrors--; return apiError(res, 429, "RESOURCE_EXHAUSTED", "Quota exceeded for quota metric 'Queries'.", "rateLimitExceeded"); }
        const q = JSON.parse(body) as { startDate?: string; endDate?: string; dimensions?: string[]; rowLimit?: number; startRow?: number; type?: string };
        if (!q.startDate || !q.endDate || q.endDate < q.startDate) return apiError(res, 400, "INVALID_ARGUMENT", "startDate and endDate are required.", "badRequest");
        const rowLimit = q.rowLimit ?? 1000;
        if (rowLimit < 1 || rowLimit > 25_000) return apiError(res, 400, "INVALID_ARGUMENT", "rowLimit must be between 1 and 25000.", "badRequest");
        if (JSON.stringify(q.dimensions) !== JSON.stringify(["date", "query", "page"])) return apiError(res, 400, "INVALID_ARGUMENT", "This mock serves dimensions [date, query, page].", "badRequest");
        const rows = (mock.data[siteUrl] ?? []).filter((r) => r.date >= q.startDate! && r.date <= q.endDate!)
          .slice(q.startRow ?? 0, (q.startRow ?? 0) + rowLimit)
          .map((r) => ({ keys: [r.date, r.query, r.page], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position }));
        return json(res, 200, rows.length ? { rows, responseAggregationType: "byPage" } : { responseAggregationType: "byPage" });
      }
      return apiError(res, 404, "NOT_FOUND", "Not found", "notFound");
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return Object.assign(mock, {
    origin,
    endpoints: { authorize: `${origin}/o/oauth2/v2/auth`, token: `${origin}/token`, revoke: `${origin}/revoke`, api: `${origin}/webmasters/v3` },
    revokeAll() { for (const r of refresh.values()) r.revoked = true; },
    async consent(authorizationUrl: string) {
      const res = await fetch(authorizationUrl, { redirect: "manual" });
      const loc = res.headers.get("location");
      if (res.status !== 302 || !loc) throw new Error(`Consent failed: HTTP ${res.status} ${await res.text()}`);
      return new URL(loc);
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  });
}
