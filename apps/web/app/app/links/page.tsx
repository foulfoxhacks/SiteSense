import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { resolveCrawl } from "@/lib/crawl-select";
import { shortUrl } from "@/lib/format";
import { CrawlPicker } from "@/components/crawl-picker";
import { Empty, PageHeader } from "@/components/ui";
import Link from "next/link";

export const metadata = { title: "Internal links" };

export default async function LinksPage({ searchParams }: { searchParams: Promise<{ crawl?: string; sort?: string }> }) {
  const sp = await searchParams;
  const s = await requireSession();
  const d = await db();
  const { crawl, crawls } = await resolveCrawl(d, s.workspace.id, sp.crawl);
  if (!crawl) return (<><PageHeader title="Internal links" /><Empty title="No completed crawl yet" /></>);
  const sort = sp.sort === "inlinks" ? "inlinks" : "pagePower";
  const stats = await repo.listPageStats(d, s.workspace.id, crawl.id, sort);
  const origin = new URL(crawl.startUrl).origin;
  return (
    <>
      <PageHeader title="Internal links" description="Page power is PageRank over this crawl's internal link graph, scaled so the strongest page is 100. It shows how internal linking distributes importance; it is not a search engine's ranking signal."
        actions={<CrawlPicker crawls={crawls} current={crawl.id} path="/app/links" keep={{ sort }} />} />
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Page</th>
            <th aria-sort={sort === "pagePower" ? "descending" : undefined}><Link className="hover:text-fg" href={`/app/links?crawl=${crawl.id}&sort=pagePower`}>Page power{sort === "pagePower" ? " ↓" : ""}</Link></th>
            <th aria-sort={sort === "inlinks" ? "descending" : undefined}><Link className="hover:text-fg" href={`/app/links?crawl=${crawl.id}&sort=inlinks`}>Links in{sort === "inlinks" ? " ↓" : ""}</Link></th>
            <th>Internal links out</th><th>External links out</th></tr></thead>
          <tbody>
            {stats.map((p) => (
              <tr key={p.id}>
                <td className="min-w-[200px] max-w-[520px] break-all font-mono text-[12px]"><Link className="hover:underline" href={`/app/crawls/${crawl.id}?page=${encodeURIComponent(p.url)}`}>{shortUrl(p.url, origin)}</Link></td>
                <td className="tabular-nums">{p.pagePower.toFixed(1)}</td>
                <td className={`tabular-nums ${p.inlinks === 0 ? "text-medium" : ""}`}>{p.inlinks}{p.inlinks === 0 && <span className="sr-only"> (no internal links point here)</span>}</td>
                <td className="tabular-nums">{p.outlinksInternal}</td>
                <td className="tabular-nums">{p.outlinksExternal}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
