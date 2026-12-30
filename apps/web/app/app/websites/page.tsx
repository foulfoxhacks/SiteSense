import Link from "next/link";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { AddWebsiteForm } from "@/components/forms";
import { buttonClass, Empty, PageHeader, Panel, StatusText } from "@/components/ui";
import { crawlNow } from "../actions";
import { privateNetworkBadge } from "@/lib/private-network";

export const metadata = { title: "Websites" };

export default async function WebsitesPage() {
  const s = await requireSession();
  const d = await db();
  const sites = await repo.listWebsites(d, s.workspace.id);
  const crawls = await repo.listCrawls(d, s.workspace.id, undefined, 500);
  const latest = (id: string) => crawls.find((c) => c.websiteId === id);
  return (
    <>
      <PageHeader title="Websites" description="Sites this workspace is authorized to crawl. SiteSense honours robots.txt, rate-limits itself and refuses private-network addresses unless an admin allows it." />
      {s.can("project.write") && <Panel title="Connect a website" className="mb-5"><AddWebsiteForm canAllowPrivate={s.can("integration.manage")} /></Panel>}
      {sites.length ? (
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Website</th><th>Latest crawl</th><th>Pages</th><th>Budget</th><th>Recrawl</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {sites.map((w) => {
                const c = latest(w.id);
                return (
                  <tr key={w.id}>
                    <td><Link className="font-mono text-[12.5px] hover:underline" href={`/app/websites/${w.id}`}>{w.url}</Link>{w.allowPrivateNetwork && <span className="ml-2 text-[11px] text-medium">{privateNetworkBadge()}</span>}</td>
                    <td>{c ? <><StatusText status={c.status} /> <span className="text-muted">{ago(c.createdAt)}</span></> : <span className="text-muted">Never crawled</span>}</td>
                    <td className="tabular-nums">{c?.pagesCrawled ?? "–"}</td>
                    <td className="tabular-nums text-muted">{w.crawlMaxPages.toLocaleString()} pages, depth {w.crawlMaxDepth}</td>
                    <td className="text-muted">{w.recrawlIntervalHours ? `every ${w.recrawlIntervalHours}h` : "manual"}</td>
                    <td className="text-right">
                      {s.can("crawl.run") && <form action={crawlNow}><input type="hidden" name="websiteId" value={w.id} /><button className={buttonClass.secondary} type="submit">Crawl now</button></form>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <Empty title="No websites yet">Connect a site above. The first crawl runs when you choose Crawl now, or on the schedule you set.</Empty>}
    </>
  );
}
