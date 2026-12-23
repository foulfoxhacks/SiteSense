/**
 * GitHub collection (operation `github.collect`): reads each repository of a connection and stores one
 * observed reading per repository. Read only towards GitHub. Runs at most once a day per connection on
 * schedule (GITHUB_SCHEDULE_INTERVAL_MS), and at most GITHUB_COLLECTS_PER_DAY times a day in total.
 * A rate-limit answer fails the attempt with GitHub's wait, so the queue retries no earlier than that.
 */
import * as repo from "@sitesense/database";
import type { Db } from "@sitesense/database";
import { GithubError, githubRepoStats, githubRepos, GITHUB_PROVIDER } from "@sitesense/integrations";
import type { Operation } from "./operations";

export const GITHUB_SCHEDULE_INTERVAL_MS = 20 * 3600_000;
export const GITHUB_COLLECTS_PER_DAY = 6;
const uuidRe = /^[0-9a-f-]{36}$/i;

class RateLimited extends Error { constructor(message: string, readonly retryAfterMs: number | null) { super(message); } }

export const collectGithub: Operation<{ connectionId: string }, { repos: number; readings: string[]; requests: number }> = {
  type: "github.collect",
  agent: "observation-agent",
  mutates: false, // reads GitHub; writes only SiteSense's own records
  risk: "low",
  title: () => "Read GitHub repository statistics",
  expectedResult: "One observed reading per repository: stars, forks, watchers, open issues and pull requests, releases, issues opened and closed in the last 7 days",
  validate: (input) => {
    const i = input as { connectionId?: unknown };
    if (typeof i?.connectionId !== "string" || !uuidRe.test(i.connectionId)) throw new Error("connectionId must be a UUID");
    return { connectionId: i.connectionId };
  },
  cost: async (db: Db, workspaceId: string, input) => {
    const row = (await repo.listIntegrations(db, workspaceId, GITHUB_PROVIDER)).find((r) => r.id === input.connectionId);
    return { api_calls: 4 * (row ? githubRepos(row.config).length : 1) };
  },
  targets: (i) => [`integration:${i.connectionId}`],
  rate: (i) => ({ key: `github:${i.connectionId}`, limit: GITHUB_COLLECTS_PER_DAY, periodMs: 86_400_000 }),
  async run(ctx, input) {
    const { db, workspaceId } = ctx;
    const row = (await repo.listIntegrations(db, workspaceId, GITHUB_PROVIDER)).find((r) => r.id === input.connectionId);
    if (!row || row.status === "revoked") throw new Error("GitHub connection not found in this workspace");
    if (row.status !== "connected") throw new Error(`The GitHub connection is ${row.status}; check it or turn it on first`);
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set, so the GitHub token cannot be read");
    const token = await repo.integrationSecret(db, workspaceId, row.id, secretKey);
    if (!token) throw new Error("The stored GitHub token is missing; connect again");
    const done = new Set<string>((ctx.previousResult?.done as string[] | undefined) ?? []);
    const readings: string[] = (ctx.previousResult?.readings as string[] | undefined) ?? [];
    let requests = 0;
    try {
      for (const name of githubRepos(row.config)) {
        if (done.has(name)) continue; // a retry continues where the last attempt stopped
        const s = await githubRepoStats(token, name, 7, new Date(), ctx.signal);
        requests += s.requests;
        const r = await repo.insertGithubSnapshot(db, {
          workspaceId, integrationId: row.id, repo: s.repo, stars: s.stars, forks: s.forks, watchers: s.watchers, openIssuesAndPrs: s.openIssuesAndPrs,
          releases: s.releases, releasesCapped: s.releasesCapped, latestRelease: s.latestRelease, issuesOpened: s.issuesOpened, issuesClosed: s.issuesClosed, periodDays: s.periodDays,
        });
        done.add(name); readings.push(r.id);
        await ctx.saveProgress({ done: [...done], readings });
        await ctx.heartbeat?.();
      }
      await repo.consumeBudget(db, workspaceId, "api_calls", requests);
      await repo.recordIntegrationUse(db, workspaceId, row.id, { ok: true });
      return { repos: done.size, readings, requests };
    } catch (e) {
      await repo.consumeBudget(db, workspaceId, "api_calls", requests);
      const g = e instanceof GithubError ? e : null;
      if (g?.kind === "auth") await repo.recordIntegrationUse(db, workspaceId, row.id, { ok: false, error: g.message, status: "error" });
      else await repo.recordIntegrationUse(db, workspaceId, row.id, { ok: false, error: (e as Error).message });
      if (g?.kind === "rate-limited") throw new RateLimited(`${g.message}. Retrying after GitHub's wait.`, g.retryAfterMs);
      throw e;
    }
  },
  async verify(ctx, input, result) {
    const row = (await repo.listIntegrations(ctx.db, ctx.workspaceId, GITHUB_PROVIDER)).find((r) => r.id === input.connectionId);
    const expected = row ? githubRepos(row.config).length : 0;
    if (result.readings.length !== expected) return { ok: false, detail: `Stored ${result.readings.length} readings for ${expected} repositories` };
    return { ok: true, detail: `Stored ${result.readings.length} observed reading${result.readings.length === 1 ? "" : "s"} from GitHub (${result.requests} requests).` };
  },
};

/** Proposes a daily collection for every active GitHub connection that was not read recently. */
export async function scheduleGithubCollections(db: Db, workspaceId: string, inFlight: Set<string>, propose: (input: { connectionId: string }) => Promise<string>, now = new Date()) {
  const ids: string[] = [];
  for (const c of await repo.listIntegrations(db, workspaceId, GITHUB_PROVIDER)) {
    if (c.status !== "connected" || inFlight.has(`integration:${c.id}`)) continue;
    const last = await repo.lastGithubReading(db, workspaceId, c.id);
    if (last && now.getTime() - last.getTime() < GITHUB_SCHEDULE_INTERVAL_MS) continue;
    ids.push(await propose({ connectionId: c.id }));
  }
  return ids;
}
