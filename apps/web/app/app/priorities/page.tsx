import Link from "next/link";
import * as repo from "@sitesense/database";
import { scoreFinding } from "@sitesense/autopilot";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { shortUrl } from "@/lib/format";
import { Empty, PageHeader, SeverityBadge } from "@/components/ui";

export const metadata = { title: "Priorities" };

export default async function PrioritiesPage() {
  const s = await requireSession();
  const d = await db();
  const sites = await repo.listWebsites(d, s.workspace.id);
  const crawls = await repo.listCrawls(d, s.workspace.id, undefined, 300);
  const latest = sites.map((w) => crawls.find((c) => c.websiteId === w.id && c.status === "succeeded")).filter(Boolean) as typeof crawls;
  const rows = (await Promise.all(latest.map(async (c) => (await repo.listFindings(d, s.workspace.id, c.id)).filter((f) => f.state !== "resolved").map((f) => ({ f, c, sc: scoreFinding(f) })))))
    .flat().sort((a, b) => (b.sc.status === "scored" ? b.sc.value : -1) - (a.sc.status === "scored" ? a.sc.value : -1));
  return (
    <>
      <PageHeader title="Priorities" description="Open findings from each website's latest crawl, ranked by a transparent score: severity and breadth raise it, estimated fix cost and risk lower it. Scores are rounded to 5 because the inputs are judgments, not measurements." />
      {rows.length ? (
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Score</th><th>Finding</th><th>Severity</th><th>Website</th><th>URLs</th><th>State</th></tr></thead>
            <tbody>
              {rows.map(({ f, c, sc }) => (
                <tr key={f.id}>
                  <td className="font-mono tabular-nums">{sc.status === "scored" ? sc.value : "?"}</td>
                  <td><Link className="hover:underline" href={`/app/audit?crawl=${c.id}&finding=${f.id}#f-${f.id}`}>{f.title}</Link></td>
                  <td><SeverityBadge severity={f.severity} /></td>
                  <td className="font-mono text-[12px]">{shortUrl(c.startUrl)}</td>
                  <td className="tabular-nums">{f.affectedUrls.length}</td>
                  <td className="text-muted">{f.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="Nothing to prioritize yet">Priorities come from audit findings. Run a crawl first.</Empty>}
    </>
  );
}
