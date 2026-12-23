import Link from "next/link";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { observedIn } from "@/lib/competitors";
import { shortUrl } from "@/lib/format";
import { buttonClass, Empty, inputClass, labelClass, PageHeader } from "@/components/ui";

export const metadata = { title: "Backlinks" };
export const dynamic = "force-dynamic";

const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export default async function BacklinksPage({ searchParams }: { searchParams: Promise<{ website?: string; state?: string }> }) {
  const q = await searchParams;
  const s = await requireSession();
  const d = await db();
  const [sites, comps] = await Promise.all([repo.listWebsites(d, s.workspace.id), repo.listCompetitors(d, s.workspace.id)]);
  const websiteId = sites.some((w) => w.id === q.website) ? q.website : undefined;
  const state = q.state === "lost" || q.state === "all" ? q.state : "active";
  const links = await repo.listBacklinks(d, s.workspace.id, { websiteId, state: state === "all" ? undefined : state });
  const sourceName = (l: (typeof links)[number]) => l.sourceKind === "competitor"
    ? { label: "competitor", href: `/app/competitors/${l.sourceId}`, name: comps.find((c) => c.id === l.sourceId)?.label || new URL(l.sourceUrl).host }
    : { label: "your website", href: `/app/websites/${l.sourceId}`, name: new URL(l.sourceUrl).host };
  return (
    <>
      <PageHeader title="Backlinks" description="Links to your websites that SiteSense saw on pages it crawled itself: your competitors' pages and your other websites. This is not a complete backlink index. SiteSense uses no third-party link database and estimates nothing; a link is listed only if it was observed, with the crawl it was seen in." />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-3">
        <div className="min-w-[200px] max-w-full"><label htmlFor="bl-site" className={labelClass}>Website</label>
          <select id="bl-site" name="website" defaultValue={websiteId ?? ""} className={inputClass}>
            <option value="">All websites</option>
            {sites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}
          </select>
        </div>
        <div><label htmlFor="bl-state" className={labelClass}>Show</label>
          <select id="bl-state" name="state" defaultValue={state} className={inputClass}>
            <option value="active">Present in the latest crawl</option><option value="lost">Gone</option><option value="all">All</option>
          </select>
        </div>
        <button className={buttonClass.secondary} type="submit">Apply</button>
      </form>
      {links.length ? (
        <div className="table-wrap">
          <table className="data">
            <caption className="sr-only">Discovered backlinks</caption>
            <thead><tr><th>Linking page</th><th>Your page</th><th>Anchor text</th><th>Type</th><th>Evidence</th><th>State</th></tr></thead>
            <tbody>{links.map((l) => {
              const src = sourceName(l);
              return (
                <tr key={l.id}>
                  <td className="break-all font-mono text-[12px]">{shortUrl(l.sourceUrl)}<span className="block font-sans text-[11.5px] text-muted">{src.label}: <Link className="underline" href={src.href}>{src.name}</Link></span></td>
                  <td className="break-all font-mono text-[12px]">{shortUrl(l.targetUrl)}</td>
                  <td>{l.anchorText ?? <span className="text-muted">none</span>}</td>
                  <td>{l.nofollow ? "nofollow" : "followed"}</td>
                  <td className="text-[12px] text-muted">{observedIn(new URL(l.sourceUrl).host, l.lastSeenAt)}<span className="block">first seen {day(l.firstSeenAt)}</span></td>
                  <td>{l.lostAt ? <span className="text-medium">gone since {day(l.lostAt)}</span> : <span className="text-ok">present</span>}</td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      ) : <Empty title={state === "lost" ? "No lost links" : "No backlinks observed yet"} action={<Link className={buttonClass.secondary} href="/app/competitors">Competitors</Link>}>Links appear here after SiteSense crawls a competitor, or another of your websites, and finds pages linking to your site.</Empty>}
    </>
  );
}
