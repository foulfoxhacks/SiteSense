/**
 * A local stand-in for the parts of GitHub's REST API that SiteSense reads, following the documented
 * shapes: /rate_limit (resources.core, no deprecated `rate` under 2026-03-10), /repos/{o}/{r},
 * /repos/{o}/{r}/releases, /search/issues. It checks the version and auth headers. Nothing here
 * talks to GitHub.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockRepo { full_name: string; stargazers_count: number; forks_count: number; subscribers_count: number; open_issues_count: number; releases: Array<{ tag_name: string; name: string | null; published_at: string; draft?: boolean; prerelease?: boolean }>; opened: number; closed: number }
export type GithubScripted = { status: number; body?: unknown; headers?: Record<string, string> };

export interface GithubMock {
  origin: string;
  token: string;
  repos: Map<string, MockRepo>;
  /** Replies used before normal handling, one per request. */
  script: GithubScripted[];
  log: Array<{ path: string; query: string; headers: http.IncomingHttpHeaders }>;
  close(): Promise<void>;
}

export async function startGithubMock(opts: { token?: string } = {}): Promise<GithubMock> {
  const mock = { token: opts.token ?? "github_pat_TEST0000000000000000000000000000", repos: new Map<string, MockRepo>(), script: [] as GithubScripted[], log: [] as GithubMock["log"] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    mock.log.push({ path: url.pathname, query: url.search, headers: req.headers });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4990", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600), ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers["x-github-api-version"] !== "2026-03-10") return send(400, { message: "Unsupported or missing X-GitHub-Api-Version" });
    if (req.headers.authorization !== `Bearer ${mock.token}`) return send(401, { message: "Bad credentials" });
    if (req.method !== "GET") return send(404, { message: "Not Found" });
    const next = mock.script.shift();
    if (next) return send(next.status, next.body ?? { message: "scripted" }, next.headers);
    if (url.pathname === "/rate_limit") return send(200, { resources: { core: { limit: 5000, remaining: 4990, reset: 0, used: 10 }, search: { limit: 30, remaining: 30, reset: 0, used: 0 } } });
    const m = /^\/repos\/([^/]+\/[^/]+)(\/releases)?$/.exec(url.pathname);
    if (m) {
      const r = mock.repos.get(m[1]!.toLowerCase());
      if (!r) return send(404, { message: "Not Found" });
      if (m[2]) return send(200, r.releases.map((x) => ({ draft: false, prerelease: false, ...x })));
      const { releases: _r, opened: _o, closed: _c, ...pub } = r;
      return send(200, pub);
    }
    if (url.pathname === "/search/issues") {
      const q = url.searchParams.get("q") ?? "";
      const name = /repo:(\S+)/.exec(q)?.[1]?.toLowerCase();
      const r = name ? mock.repos.get(name) : undefined;
      if (!r || !/is:issue/.test(q)) return send(422, { message: "Validation Failed" });
      return send(200, { total_count: /created:>=\d{4}-\d{2}-\d{2}/.test(q) ? r.opened : /closed:>=\d{4}-\d{2}-\d{2}/.test(q) ? r.closed : 0, incomplete_results: false, items: [] });
    }
    send(404, { message: "Not Found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(mock, { origin, close: () => new Promise<void>((r) => server.close(() => r())) });
}
