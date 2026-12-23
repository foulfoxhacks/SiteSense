import * as repo from "@sitesense/database";
import { githubBase, githubRepos } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { ConnectGithubForm } from "@/components/growth-forms";
import { buttonClass, PageHeader, Panel, Provenance, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction } from "../actions";
import { collectGithubNowAction, removeGithubAction, toggleGithubAction } from "./actions";

export const metadata = { title: "Developer growth" };
export const dynamic = "force-dynamic";

const delta = (a: number, b: number | undefined) => (b === undefined ? "" : a === b ? " (no change)" : ` (${a > b ? "+" : ""}${a - b})`);

export default async function DeveloperPage() {
  const s = await requireSession();
  const d = await db();
  const manage = s.can("integration.manage");
  const [conns, health, observed] = await Promise.all([repo.listIntegrations(d, s.workspace.id, "github"), repo.listIntegrationHealth(d, s.workspace.id, "github"), repo.githubObservedRepos(d, s.workspace.id)]);
  const active = conns.filter((c) => c.status !== "revoked");
  const series = await Promise.all(observed.map(async (o) => ({ repo: o.repo, rows: await repo.listGithubSnapshots(d, s.workspace.id, o.repo, 30) })));
  const base = githubBase();
  return (
    <>
      <PageHeader title="Developer growth" description="Stars, forks, watchers, releases and issues for your GitHub repositories, as SiteSense observed them. Each reading is kept, so changes over time come from real observations. Read only. Built and tested against a local copy of GitHub's documented REST API; not yet verified against GitHub, and it needs a token to connect." />
      {base !== "https://api.github.com" && <p role="note" className="mb-4 rounded border border-line bg-raised px-3 py-2 text-[13px]">Calls go to {base} (SITESENSE_GITHUB_API_BASE), not to api.github.com.</p>}
      {series.length > 0 ? series.map(({ repo: name, rows }) => {
        const [now, prev] = rows;
        return (
          <Panel key={name} title={name} className="mb-5">
            {now && <p className="mb-3 text-[13px]">Latest reading: {now.stars} stars{delta(now.stars, prev?.stars)}, {now.forks} forks, {now.watchers} watchers, {now.openIssuesAndPrs} open issues and pull requests. {now.issuesOpened} issues opened and {now.issuesClosed} closed in the {now.periodDays} days before. {now.releases}{now.releasesCapped ? "+" : ""} releases{now.latestRelease ? `, latest ${now.latestRelease.tag}${now.latestRelease.publishedAt ? ` (${now.latestRelease.publishedAt.slice(0, 10)})` : ""}` : ""}.</p>}
            {now && <Provenance source="GitHub REST API" method={`reading by SiteSense`} at={now.observedAt} certainty="verified" />}
            <div className="table-wrap mt-3"><table className="data">
              <caption className="sr-only">Readings of {name}</caption>
              <thead><tr><th>Observed</th><th>Stars</th><th>Forks</th><th>Watchers</th><th>Open issues and PRs</th><th>Issues opened / closed</th></tr></thead>
              <tbody>{rows.map((r) => (
                <tr key={r.id}><td className="whitespace-nowrap">{r.observedAt.toISOString().slice(0, 16).replace("T", " ")} UTC</td><td className="tabular-nums">{r.stars}</td><td className="tabular-nums">{r.forks}</td><td className="tabular-nums">{r.watchers}</td><td className="tabular-nums">{r.openIssuesAndPrs}</td><td className="tabular-nums">{r.issuesOpened} / {r.issuesClosed}</td></tr>
              ))}</tbody>
            </table></div>
          </Panel>
        );
      }) : <p className="mb-5 text-[13px] text-muted">No readings yet. Connect GitHub below and choose "Read now".</p>}
      <Panel title="GitHub connections" className="mb-5">
        {active.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Connection</th><th>Status</th><th>Last check</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{active.map((c) => {
              const h = health.find((x) => x.connectionId === c.id);
              const on = c.status === "connected";
              return (
                <tr key={c.id}>
                  <td><span className="break-all">{c.label}</span><span className="block break-all font-mono text-[12px] text-muted">{githubRepos(c.config).join(", ")}</span></td>
                  <td>{on ? <span className="text-ok">on</span> : c.status === "error" ? <span className="text-critical">failing</span> : <span className="text-critical">off</span>}
                    {c.lastError && <span className="block break-words text-[12px] text-muted">{c.lastError}</span>}
                    <span className="block text-[12px] text-muted">last read {ago(c.lastSuccessAt)}</span></td>
                  <td>{h ? <><StatusText status={h.state} /><span className="block text-[12px] text-muted">{h.detail}</span><span className="block text-[12px] text-muted">{ago(h.checkedAt)}</span></> : <span className="text-muted">not checked yet</span>}</td>
                  <td>
                    {manage && <div className="flex flex-wrap justify-end gap-2">
                      <form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value="github" /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check connection</button></form>
                      {on && <form action={collectGithubNowAction}><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Read now</button></form>}
                      <form action={toggleGithubAction}><input type="hidden" name="connectionId" value={c.id} /><input type="hidden" name="enable" value={on ? "0" : "1"} /><button className={buttonClass.secondary} type="submit">{on ? "Turn off" : "Turn on"}</button></form>
                      <form action={removeGithubAction}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>
                    </div>}
                  </td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No GitHub connection.</p>}
      </Panel>
      {manage ? <Panel title="Connect GitHub"><ConnectGithubForm /></Panel> : <p className="text-[13px] text-muted">An owner or admin can connect GitHub.</p>}
    </>
  );
}
