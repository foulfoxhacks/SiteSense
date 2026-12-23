/**
 * GitHub (REST, read only): observed repository statistics for developer-growth tracking.
 *
 * Documented behaviour this follows (checked 2026-12-23):
 * - `X-GitHub-Api-Version: 2026-03-10` (newest; 2022-11-28 is the default when the header is absent).
 *   2026-03-10 removed `rate` from `GET /rate_limit`, so limits are read from `resources.core`.
 * - `GET /rate_limit` does not count against the primary limit; it is the free health check.
 * - Primary limit exceeded: 403 or 429 with `x-ratelimit-remaining: 0`; wait until `x-ratelimit-reset`.
 *   Secondary limits: wait `retry-after` seconds when given, else at least a minute.
 * - Counts come from `GET /repos/{owner}/{repo}` (stargazers_count, forks_count, subscribers_count,
 *   open_issues_count, which includes pull requests), `GET /repos/{owner}/{repo}/releases`, and the
 *   issue search API (`total_count` of `repo:… is:issue created:>=…` / `closed:>=…`).
 *
 * The token is a fine-grained personal access token (read-only, metadata and issues) or an OAuth
 * token, stored AES-256-GCM encrypted. SiteSense never writes to GitHub.
 */
import * as repo from "@sitesense/database";
import type { ConnectionSummary, HealthResult, IntegrationProvider, ProviderContext } from "../contract";

export const GITHUB_PROVIDER = "github";
export const GITHUB_API_VERSION = "2026-03-10";
export const GITHUB_MAX_REPOS = 10;
const TIMEOUT_MS = 20_000;
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const TOKEN_RE = /^(?:github_pat_[A-Za-z0-9_]{20,255}|gh[opsu]_[A-Za-z0-9]{30,255})$/;

let baseOverride: string | null = null;
export function configureGithubForTests(o: { base: string } | null) { baseOverride = o?.base ?? null; }
export const githubBase = () => baseOverride ?? process.env.SITESENSE_GITHUB_API_BASE ?? "https://api.github.com";

export class GithubError extends Error {
  constructor(message: string, readonly status: number | null, readonly kind: "auth" | "not-found" | "rate-limited" | "server" | "network" | "invalid", readonly retryAfterMs: number | null = null) { super(message); }
}

/** One GET with the documented headers. Rate-limit responses become GithubError("rate-limited") with the wait. */
export async function githubGet<T>(token: string, path: string, signal?: AbortSignal): Promise<{ body: T; remaining: number | null }> {
  let res: Response;
  try {
    res = await fetch(`${githubBase()}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": GITHUB_API_VERSION, "user-agent": "SiteSense" },
      redirect: "error", signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new GithubError((e as Error).name === "TimeoutError" ? "GitHub did not answer in time." : `Network error: ${(e as Error).message}`, null, "network");
  }
  const remaining = res.headers.has("x-ratelimit-remaining") ? Number(res.headers.get("x-ratelimit-remaining")) : null;
  if (res.ok) return { body: await res.json() as T, remaining };
  const body = await res.json().catch(() => null) as { message?: string } | null;
  const msg = `GitHub answered ${res.status}${body?.message ? `: ${body.message}` : ""}`;
  const retryAfter = res.headers.get("retry-after");
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (res.status === 429 || (res.status === 403 && (remaining === 0 || retryAfter !== null || /rate limit/i.test(body?.message ?? "")))) {
    const wait = retryAfter !== null ? Number(retryAfter) * 1000 : remaining === 0 && Number.isFinite(reset) ? Math.max(0, reset * 1000 - Date.now()) : 60_000;
    throw new GithubError(msg, res.status, "rate-limited", Number.isFinite(wait) ? wait : 60_000);
  }
  if (res.status === 401) throw new GithubError(msg, 401, "auth");
  if (res.status === 403 || res.status === 404) throw new GithubError(msg, res.status, "not-found");
  if (res.status === 422) throw new GithubError(msg, 422, "invalid");
  throw new GithubError(msg, res.status, "server");
}

export async function githubRateLimit(token: string) {
  const { body } = await githubGet<{ resources?: { core?: { limit: number; remaining: number; reset: number }; search?: { limit: number; remaining: number; reset: number } } }>(token, "/rate_limit");
  return { core: body.resources?.core ?? null, search: body.resources?.search ?? null };
}

export interface RepoStats {
  repo: string;
  stars: number;
  forks: number;
  watchers: number;
  /** Open issues plus open pull requests, as GitHub counts them. */
  openIssuesAndPrs: number;
  releases: number;
  releasesCapped: boolean;
  latestRelease: { tag: string; name: string | null; publishedAt: string | null } | null;
  issuesOpened: number;
  issuesClosed: number;
  periodDays: number;
  requests: number;
}

/** Reads one repository's observed numbers: 4 requests (repository, releases, two issue searches). */
export async function githubRepoStats(token: string, fullName: string, periodDays = 7, now = new Date(), signal?: AbortSignal): Promise<RepoStats> {
  if (!REPO_RE.test(fullName)) throw new GithubError(`"${fullName}" is not owner/name.`, null, "invalid");
  const r = await githubGet<{ full_name: string; stargazers_count: number; forks_count: number; subscribers_count?: number; open_issues_count: number }>(token, `/repos/${fullName}`, signal);
  const rel = await githubGet<Array<{ tag_name: string; name: string | null; published_at: string | null; draft: boolean; prerelease: boolean }>>(token, `/repos/${fullName}/releases?per_page=100`, signal);
  const published = rel.body.filter((x) => !x.draft);
  const since = new Date(now.getTime() - periodDays * 86_400_000).toISOString().slice(0, 10);
  const q = (k: "created" | "closed") => `/search/issues?per_page=1&q=${encodeURIComponent(`repo:${fullName} is:issue ${k}:>=${since}`)}`;
  const opened = await githubGet<{ total_count: number }>(token, q("created"), signal);
  const closed = await githubGet<{ total_count: number }>(token, q("closed"), signal);
  const latest = published.find((x) => !x.prerelease) ?? published[0] ?? null;
  return {
    repo: r.body.full_name ?? fullName,
    stars: r.body.stargazers_count, forks: r.body.forks_count, watchers: r.body.subscribers_count ?? 0, openIssuesAndPrs: r.body.open_issues_count,
    releases: published.length, releasesCapped: rel.body.length >= 100,
    latestRelease: latest ? { tag: latest.tag_name, name: latest.name, publishedAt: latest.published_at } : null,
    issuesOpened: opened.body.total_count, issuesClosed: closed.body.total_count, periodDays, requests: 4,
  };
}

export interface GithubConfig { label: string; token: string; repos: string[] }
type Row = Awaited<ReturnType<typeof repo.listIntegrations>>[number];

export function githubRepos(config: Record<string, unknown>): string[] {
  return Array.isArray(config.repos) ? config.repos.map(String).filter((x) => REPO_RE.test(x)) : [];
}

function summary(r: Row): ConnectionSummary {
  const facts = [`repositories: ${githubRepos(r.config).join(", ")}`];
  if (r.consecutiveFailures > 0) facts.push(`${r.consecutiveFailures} failed in a row`);
  const state = r.status === "connected" ? "active" : r.status === "disabled" ? "disabled" : r.status === "revoked" ? "revoked" : "error";
  return { id: r.id, providerId: GITHUB_PROVIDER, label: r.label, state, facts, createdAt: r.createdAt };
}
async function find(ctx: ProviderContext, id: string) {
  const r = (await repo.listIntegrations(ctx.db, ctx.workspaceId, GITHUB_PROVIDER)).find((x) => x.id === id);
  return r && r.status !== "revoked" ? r : null;
}

export const githubProvider: IntegrationProvider<GithubConfig> = {
  kind: "available",
  id: GITHUB_PROVIDER,
  name: "GitHub",
  category: "developer",
  description: "Reads stars, forks, watchers, releases and issues opened and closed for your repositories once a day, and keeps each reading so stars over time come from observations. Read only. Built and tested against a local copy of GitHub's documented REST API; not yet verified against GitHub.",
  auth: "api-key",
  capabilities: ["developer.observe"],
  managePath: "/app/developer",
  configFields: [
    { key: "label", label: "Name", type: "text" },
    { key: "token", label: "Token", type: "secret", required: true, help: "A fine-grained personal access token with read-only Metadata and Issues access to the repositories." },
    { key: "repos", label: "Repositories (owner/name, one per line)", type: "text", required: true },
  ],
  async validate(_ctx, input) {
    const errors: Record<string, string> = {};
    const token = String(input.token ?? "").trim();
    if (!TOKEN_RE.test(token)) errors.token = "Paste a GitHub token: a fine-grained token starts with github_pat_, an OAuth token with gho_.";
    const repos = [...new Set(String(input.repos ?? "").split(/[\s,]+/).map((x) => x.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "")).filter(Boolean))];
    const bad = repos.filter((x) => !REPO_RE.test(x));
    if (!repos.length) errors.repos = "Enter at least one repository as owner/name.";
    else if (bad.length) errors.repos = `Not owner/name: ${bad.slice(0, 3).join(", ")}.`;
    else if (repos.length > GITHUB_MAX_REPOS) errors.repos = `At most ${GITHUB_MAX_REPOS} repositories per connection.`;
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, config: { label: String(input.label ?? "").trim().slice(0, 120) || `GitHub (${repos[0]}${repos.length > 1 ? ` and ${repos.length - 1} more` : ""})`, token, repos } };
  },
  async connect(ctx, c) {
    const row = await repo.createIntegration(ctx.db, ctx.workspaceId, {
      provider: GITHUB_PROVIDER, label: c.label, config: { repos: c.repos }, secret: c.token, capabilities: { "developer.observe": true }, createdBy: ctx.actorId,
    }, ctx.secretKey);
    return { connection: summary(row) };
  },
  async list(ctx) {
    return (await repo.listIntegrations(ctx.db, ctx.workspaceId, GITHUB_PROVIDER)).filter((r) => r.status !== "revoked").map(summary);
  },
  /** GET /rate_limit (free) proves the token; one GET per repository proves access to it. */
  async health(ctx, id): Promise<HealthResult | null> {
    const r = await find(ctx, id);
    if (!r) return null;
    if (r.status === "disabled") return { ok: false, state: "unknown", detail: "Turned off; nothing is read from GitHub." };
    const token = await repo.integrationSecret(ctx.db, ctx.workspaceId, id, ctx.secretKey);
    if (!token) return { ok: false, state: "failing", detail: "The stored token is missing. Remove this connection and add it again." };
    try {
      const rl = await githubRateLimit(token);
      const missing: string[] = [];
      for (const name of githubRepos(r.config)) {
        try { await githubGet(token, `/repos/${name}`); } catch (e) { if (e instanceof GithubError && e.kind === "not-found") missing.push(name); else throw e; }
      }
      if (missing.length) return { ok: false, state: "failing", detail: `The token works but cannot read ${missing.join(", ")} (not found, or no access).` };
      if (r.status === "error") await repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, "connected", null);
      return { ok: true, state: "healthy", detail: `GitHub accepted the token and every repository is readable.${rl.core ? ` ${rl.core.remaining} of ${rl.core.limit} requests left this hour.` : ""}` };
    } catch (e) {
      const g = e instanceof GithubError ? e : new GithubError((e as Error).message, null, "network");
      if (g.kind === "auth") return { ok: false, state: "failing", detail: `GitHub did not accept the token: ${g.message}` };
      return { ok: false, state: "degraded", detail: `The check did not finish: ${g.message}` };
    }
  },
  async setEnabled(ctx, id, enabled) {
    if (!(await find(ctx, id))) return false;
    return repo.setIntegrationStatus(ctx.db, ctx.workspaceId, id, enabled ? "connected" : "disabled");
  },
  /** Erases the token. Revoke it on GitHub as well. Stored readings stay. */
  async revoke(ctx, id) { return repo.revokeIntegration(ctx.db, ctx.workspaceId, id); },
};
