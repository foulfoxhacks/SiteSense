import Link from "next/link";
import * as repo from "@sitesense/database";
import { COMPETITOR_MAX_PAGES } from "@sitesense/competitor-graph";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { AddCompetitorForm } from "@/components/forms";
import { buttonClass, Empty, PageHeader, Panel, StatusText } from "@/components/ui";
import { crawlCompetitorNow, removeCompetitorAction } from "../actions";
import { privateNetworkBadge } from "@/lib/private-network";

export const metadata = { title: "Competitors" };
export const dynamic = "force-dynamic";

export default async function CompetitorsPage() {
  const s = await requireSession();
  const d = await db();
  const [sites, comps] = await Promise.all([repo.listWebsites(d, s.workspace.id), repo.listCompetitors(d, s.workspace.id)]);
  const rows = await Promise.all(comps.map(async (c) => ({
    c,
    site: sites.find((w) => w.id === c.websiteId),
    last: (await repo.listCompetitorCrawls(d, s.workspace.id, c.id, 1))[0],
    links: (await repo.listBacklinks(d, s.workspace.id, { sourceKind: "competitor", sourceId: c.id, state: "active" })).length,
  })));
  return (
    <>
      <PageHeader title="Competitors" description="Sites you compare your websites with. SiteSense crawls their public pages politely (robots.txt, a page budget, one request per second by default) and shows their page inventory, the topics you share, and the links from their pages to yours. Nothing here is estimated: every number comes from pages SiteSense fetched." />
      {s.can("project.write") && (sites.length
        ? <Panel title="Add a competitor" className="mb-5"><AddCompetitorForm websites={sites.map((w) => ({ id: w.id, url: w.url }))} canAllowPrivate={s.can("integration.manage")} maxPages={COMPETITOR_MAX_PAGES} /></Panel>
        : <div className="mb-5"><Empty title="Connect a website first" action={<Link className={buttonClass.primary} href="/app/websites">Go to Websites</Link>}>Competitors are compared with one of your websites.</Empty></div>)}
      {rows.length ? (
        <div className="table-wrap">
          <table className="data">
            <caption className="sr-only">Competitors</caption>
            <thead><tr><th>Competitor</th><th>Compared with</th><th>Latest crawl</th><th>Pages</th><th>Links to you</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {rows.map(({ c, site, last, links }) => (
                <tr key={c.id}>
                  <td><Link className="break-all font-mono text-[12.5px] hover:underline" href={`/app/competitors/${c.id}`}>{c.url}</Link>{c.label && <span className="block text-[12px] text-muted">{c.label}</span>}{c.allowPrivateNetwork && <span className="block text-[11px] text-medium">{privateNetworkBadge()}</span>}</td>
                  <td className="break-all font-mono text-[12px] text-muted">{site?.url ?? "–"}</td>
                  <td>{last ? <><StatusText status={last.status} /> <span className="text-muted">{ago(last.startedAt)}</span>{last.error && <span className="block text-[12px] text-critical">{last.error}</span>}</> : <span className="text-muted">Never crawled</span>}</td>
                  <td className="tabular-nums">{last?.pagesCrawled ?? "–"}<span className="block text-[11.5px] text-muted">budget {c.crawlMaxPages.toLocaleString()}</span></td>
                  <td className="tabular-nums">{links}</td>
                  <td>
                    <div className="flex flex-wrap justify-end gap-2">
                      {s.can("crawl.run") && <form action={crawlCompetitorNow}><input type="hidden" name="competitorId" value={c.id} /><button className={buttonClass.secondary} type="submit">Crawl now</button></form>}
                      {s.can("project.write") && <form action={removeCompetitorAction}><input type="hidden" name="competitorId" value={c.id} /><button className={buttonClass.danger} type="submit" aria-label={`Remove ${c.url}`}>Remove</button></form>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : sites.length ? <Empty title="No competitors yet">Add a site above, then choose Crawl now. SiteSense never uses search result scraping or third-party link databases.</Empty> : null}
    </>
  );
}
