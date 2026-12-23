import Link from "next/link";
import * as repo from "@sitesense/database";
import { allowedRoots, getAdapterFactory, listAdapterFactories, NEXT_SUPPORTS, STATIC_SUPPORTS, suggestFor, WORDPRESS_SUPPORTS, type PatchKind } from "@sitesense/adapters";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { REMEDIATION_STATUS_TEXT } from "@/lib/remediation-status";
import { ProposeRemediationForm, RemoveSiteConnection, SiteConnectionForm } from "@/components/remediation-forms";
import { Empty, PageHeader, Panel, SeverityBadge } from "@/components/ui";

export const metadata = { title: "Remediation" };
export const dynamic = "force-dynamic";

const SUPPORTS: Record<string, readonly PatchKind[]> = { static: STATIC_SUPPORTS, nextjs: NEXT_SUPPORTS, wordpress: WORDPRESS_SUPPORTS };
const fmt = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const MAX_SUGGESTIONS = 12;

export default async function RemediationPage() {
  const s = await requireSession();
  const d = await db();
  const ws = s.workspace.id;
  const [sites, conns, all, wp, budgets] = await Promise.all([repo.listWebsites(d, ws), repo.listSiteConnections(d, ws), repo.listRemediations(d, ws, { limit: 200 }), repo.listIntegrations(d, ws, "wordpress"), repo.budgetsFor(d, ws)]);
  const siteLabel = new Map(sites.map((w) => [w.id, new URL(w.url).host]));
  const connBySite = new Map(conns.map((c) => [c.websiteId, c]));
  const admin = s.can("integration.manage");
  const budget = budgets.find((b) => b.kind === "remediations");
  const proposeSites = conns.filter((c) => c.status === "active" && siteLabel.has(c.websiteId)).map((c) => ({ id: c.websiteId, label: siteLabel.get(c.websiteId)!, supports: [...(SUPPORTS[c.kind] ?? STATIC_SUPPORTS)] }));

  // Suggestions from the latest finished crawl of each connected site.
  const suggestions: Array<{ key: string; websiteId: string; site: string; severity: string; finding: string; title: string; kind: PatchKind; summary: string; values: Record<string, string>; fingerprint: string }> = [];
  if (s.can("project.write")) {
    for (const ps of proposeSites) {
      const site = sites.find((w) => w.id === ps.id)!;
      const crawl = (await repo.listCrawls(d, ws, ps.id, 5)).find((c) => c.status === "succeeded");
      if (!crawl) continue;
      for (const f of await repo.listFindings(d, ws, crawl.id)) {
        if (f.state === "resolved" || suggestions.length >= MAX_SUGGESTIONS) continue;
        for (const sg of suggestFor({ checkId: f.checkId, affectedUrls: f.affectedUrls, evidence: f.evidence as Record<string, unknown> }, { siteUrl: site.url, supports: ps.supports })) {
          if (suggestions.length >= MAX_SUGGESTIONS) break;
          suggestions.push({ key: `${f.id}-${suggestions.length}`, websiteId: ps.id, site: ps.label, severity: f.severity, finding: f.fingerprint, title: f.title, kind: sg.kind, summary: sg.summary, values: { ...(sg.path ? { path: sg.path } : {}), ...sg.prefill }, fingerprint: f.fingerprint });
        }
      }
    }
  }

  const waiting = all.filter((r) => r.status === "awaiting_approval");
  const running = all.filter((r) => ["approved", "applying", "verifying", "rolling_back"].includes(r.status));
  const history = all.filter((r) => !waiting.includes(r) && !running.includes(r));
  const table = (rows: typeof all, empty: string) => rows.length ? (
    <div className="table-wrap">
      <table className="data">
        <thead><tr><th>Change</th><th>Website</th><th>Status</th><th>Updated</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id}>
            <td className="break-words"><Link className="underline" href={`/app/remediation/${r.id}`}>{r.title}</Link><div className="text-[12px] text-muted">{r.edits.length} file(s) or field(s); proposed by {r.proposedByKind === "user" ? "a person" : r.proposedByKind === "api_key" ? "an API key" : `agent ${r.proposedBy}`}</div></td>
            <td>{siteLabel.get(r.websiteId) ?? "removed"}</td>
            <td>{REMEDIATION_STATUS_TEXT[r.status]}</td>
            <td className="whitespace-nowrap text-muted">{fmt(r.updatedAt)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  ) : <p className="text-[13px] text-muted">{empty}</p>;

  return (
    <>
      <PageHeader title="Remediation" description="Typed changes to your websites. Each change is planned as an exact diff, applied only after approval, verified, and rolled back automatically if the result differs from the plan." />
      {budget && budget.limit === 0 && (
        <p role="note" className="mb-4 rounded border border-line-strong bg-raised p-3 text-[13px]">The remediations budget is 0, so approved changes are refused without writing anything. An owner or admin can set a daily limit on <Link className="underline" href="/app/automation/policies">Policies &amp; budgets</Link>.</p>
      )}
      <Panel title="Waiting for approval" className="mb-5">{table(waiting, "Nothing is waiting for approval.")}</Panel>
      {running.length > 0 && <Panel title="In progress" className="mb-5">{table(running, "")}</Panel>}

      <Panel title="Connected websites" className="mb-5">
        {conns.length ? (
          <ul className="mb-4 space-y-2 text-[13px]">{conns.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">{siteLabel.get(c.websiteId) ?? "removed website"}</span>
              <span className="text-muted">{getAdapterFactory(c.kind)?.label ?? c.kind}{typeof c.config.root === "string" ? <>: <span className="break-all font-mono">{c.config.root}</span></> : ""}; {c.liveVerify ? "verified on the live site" : "verified in the project (the live site is not fetched)"}</span>
              {admin && <RemoveSiteConnection websiteId={c.websiteId} label={siteLabel.get(c.websiteId) ?? "website"} />}
            </li>
          ))}</ul>
        ) : <p className="mb-4 text-[13px] text-muted">No website is connected for changes yet. Until one is, SiteSense only reports problems.</p>}
        {admin ? (sites.length ? (
          <SiteConnectionForm
            sites={sites.map((w) => ({ id: w.id, label: new URL(w.url).host, connected: connBySite.get(w.id) ? getAdapterFactory(connBySite.get(w.id)!.kind)?.label ?? connBySite.get(w.id)!.kind : null }))}
            adapters={listAdapterFactories().map((f) => ({ kind: f.kind, label: f.label, location: f.location }))}
            wordpress={wp.filter((c) => c.status === "connected").map((c) => ({ id: c.id, label: c.label }))}
            roots={allowedRoots(process.env)}
          />
        ) : <p className="text-[13px]">Add a website on <Link className="underline" href="/app/websites">Websites</Link> first.</p>) : <p className="text-[13px] text-muted">Owners and admins connect websites.</p>}
      </Panel>

      {s.can("project.write") && proposeSites.length > 0 && (
        <>
          <Panel title="Suggested from the latest audit" className="mb-5">
            {suggestions.length ? (
              <ul className="space-y-4">{suggestions.map((sg, i) => (
                <li key={sg.key} className="rounded border border-line p-3">
                  <p className="mb-2 flex flex-wrap items-center gap-2 text-[13px]"><SeverityBadge severity={sg.severity as "critical"} /> <span className="font-medium">{sg.title}</span> <span className="text-muted">on {sg.site}</span></p>
                  <p className="mb-2 break-words text-[13px]">{sg.summary}</p>
                  <ProposeRemediationForm sites={proposeSites} initial={{ websiteId: sg.websiteId, kind: sg.kind, values: sg.values, finding: sg.fingerprint }} idPrefix={`p-s${i}`} />
                </li>
              ))}</ul>
            ) : <p className="text-[13px] text-muted">No audit finding of a connected website has a change SiteSense can make. Run a crawl on <Link className="underline" href="/app/websites">Websites</Link> to refresh.</p>}
          </Panel>
          <Panel title="Propose a change" className="mb-5"><ProposeRemediationForm sites={proposeSites} /></Panel>
        </>
      )}

      <Panel title="History">{history.length ? table(history, "") : <Empty title="No changes yet">Proposed changes and their results appear here.</Empty>}</Panel>
    </>
  );
}
