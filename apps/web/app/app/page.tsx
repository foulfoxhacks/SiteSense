import Link from "next/link";
import * as repo from "@sitesense/database";
import { scoreFinding } from "@sitesense/autopilot";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { readRecoveryStatus } from "@/lib/recovery";
import { ago, shortUrl } from "@/lib/format";
import { buttonClass, Empty, PageHeader, Panel, SeverityBadge, Stat, StatusText } from "@/components/ui";

export const metadata = { title: "Dashboard" };

export default async function Dashboard() {
  const s = await requireSession();
  const d = await db();
  const [summary, crawls, pending, actions, sites] = await Promise.all([
    repo.workspaceSummary(d, s.workspace.id),
    repo.listCrawls(d, s.workspace.id, undefined, 8),
    repo.listActions(d, s.workspace.id, { status: ["awaiting_approval"], limit: 5 }),
    repo.listActions(d, s.workspace.id, { limit: 8 }),
    repo.listWebsites(d, s.workspace.id),
  ]);
  const rec = readRecoveryStatus();

  // Top priorities: open findings from each website's latest successful crawl.
  const latest = new Map<string, string>();
  for (const c of await repo.listCrawls(d, s.workspace.id, undefined, 200)) if (c.status === "succeeded" && !latest.has(c.websiteId)) latest.set(c.websiteId, c.id);
  const findings = (await Promise.all([...latest.values()].map((id) => repo.listFindings(d, s.workspace.id, id)))).flat().filter((f) => f.state !== "resolved");
  const top = findings.map((f) => ({ f, sc: scoreFinding(f) })).sort((a, b) => (b.sc.status === "scored" ? b.sc.value : -1) - (a.sc.status === "scored" ? a.sc.value : -1)).slice(0, 6);

  if (!sites.length) {
    return (
      <>
        <PageHeader title="Dashboard" description={`Workspace ${s.workspace.name}`} />
        <Empty title="Connect your first website" action={<Link className={buttonClass.primary} href="/app/websites">Connect a website</Link>}>
          SiteSense crawls it, audits it and shows evidence for every finding. Nothing here is sample data, so this page stays empty until a crawl runs.
        </Empty>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Dashboard" description={<>Workspace {s.workspace.name}. Autonomy: <Link className="text-accent hover:underline" href="/app/automation/policies">{s.workspace.autonomy}</Link>.</>} />
      <div className="mb-5 grid grid-cols-2 divide-x divide-y divide-line overflow-hidden rounded-md border border-line bg-surface sm:grid-cols-4 sm:divide-y-0 lg:grid-cols-7">
        <Stat label="Websites" value={summary.websites} href="/app/websites" />
        <Stat label="Crawls" value={summary.crawls} href="/app/crawls" />
        <Stat label="Open findings" value={summary.openFindings} href="/app/audit" tone={summary.openFindings ? "warn" : undefined} />
        <Stat label="Awaiting approval" value={summary.awaitingApproval} href="/app/automation" tone={summary.awaitingApproval ? "warn" : undefined} />
        <Stat label="Failed actions, 7 days" value={summary.failedActions7d} href="/app/automation" tone={summary.failedActions7d ? "bad" : undefined} />
        <Stat label="Active jobs" value={summary.activeJobs} href="/app/operations" />
        <Stat label="Open incidents" value={rec ? rec.openIncidents.length : "n/a"} href="/app/operations" tone={rec?.openIncidents.length ? "bad" : undefined} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.4fr_1fr] [&>*]:min-w-0">
        <Panel title="Highest-priority findings" action={<Link href="/app/priorities" className="text-[12px] text-accent hover:underline">All priorities</Link>}>
          {top.length ? (
            <ul className="-my-2 divide-y divide-line">
              {top.map(({ f, sc }) => (
                <li key={f.id} className="flex items-start gap-3 py-2">
                  <span className="w-9 shrink-0 pt-px text-right font-mono text-[12px] text-muted" title="Priority score, 0–100">{sc.status === "scored" ? sc.value : "?"}</span>
                  <div className="min-w-0 flex-1">
                    <Link href={`/app/audit?crawl=${f.crawlId}&finding=${f.id}#f-${f.id}`} className="hover:underline">{f.title}</Link>
                    <p className="truncate font-mono text-[11.5px] text-muted">{f.affectedUrls.slice(0, 2).map((u) => shortUrl(u)).join("  ")}{f.affectedUrls.length > 2 ? `  +${f.affectedUrls.length - 2}` : ""}</p>
                  </div>
                  <SeverityBadge severity={f.severity} />
                </li>
              ))}
            </ul>
          ) : <p className="text-[13px] text-muted">No open findings in the latest crawls.</p>}
        </Panel>

        <div className="space-y-5">
          <Panel title="Waiting for your approval">
            {pending.length ? (
              <ul className="-my-1 space-y-2">
                {pending.map((a) => <li key={a.id}><Link className="hover:underline" href={`/app/automation/${a.id}`}>{a.title}</Link> <span className="text-[12px] text-muted">by {a.agent}, {ago(a.createdAt)}</span></li>)}
              </ul>
            ) : <p className="text-[13px] text-muted">Nothing is waiting.</p>}
          </Panel>
          <Panel title="Recent crawls" action={<Link href="/app/crawls" className="text-[12px] text-accent hover:underline">Crawl explorer</Link>}>
            <ul className="-my-1 space-y-1.5 text-[13px]">
              {crawls.map((c) => (
                <li key={c.id} className="flex justify-between gap-3">
                  <Link href={`/app/crawls/${c.id}`} className="truncate font-mono text-[12px] hover:underline">{shortUrl(c.startUrl)}</Link>
                  <span className="shrink-0 text-[12px]"><StatusText status={c.status} /> <span className="text-muted">{c.pagesCrawled} pages, {ago(c.createdAt)}</span></span>
                </li>
              ))}
              {!crawls.length && <li className="text-muted">No crawls yet.</li>}
            </ul>
          </Panel>
        </div>
      </div>

      <Panel title="AutoPilot activity" className="mt-5" action={<Link href="/app/automation" className="text-[12px] text-accent hover:underline">AutoPilot</Link>}>
        {actions.length ? (
          <ol className="-my-1 space-y-1.5 text-[13px]">
            {actions.map((a) => (
              <li key={a.id} className="flex flex-wrap gap-x-3">
                <span className="w-20 shrink-0 text-[12px] text-muted">{ago(a.updatedAt)}</span>
                <Link href={`/app/automation/${a.id}`} className="hover:underline">{a.title}</Link>
                <StatusText status={a.status} />
                <span className="text-[12px] text-muted">{a.agent}, trigger {a.trigger}</span>
              </li>
            ))}
          </ol>
        ) : <p className="text-[13px] text-muted">No actions yet.</p>}
      </Panel>
    </>
  );
}
