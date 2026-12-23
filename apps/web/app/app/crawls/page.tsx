import Link from "next/link";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { Empty, PageHeader, StatusText } from "@/components/ui";

export const metadata = { title: "Crawl explorer" };

export default async function CrawlsPage() {
  const s = await requireSession();
  const crawls = await repo.listCrawls(await db(), s.workspace.id, undefined, 100);
  return (
    <>
      <PageHeader title="Crawl explorer" description="Every crawl is kept with its pages, links, headers and redirect chains, so findings can be traced back to what was fetched." />
      {crawls.length ? (
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Website</th><th>Status</th><th>Pages</th><th>Started</th><th>Duration</th><th>Robots.txt</th><th>Sitemap URLs</th></tr></thead>
            <tbody>
              {crawls.map((c) => (
                <tr key={c.id}>
                  <td><Link className="font-mono text-[12.5px] hover:underline" href={`/app/crawls/${c.id}`}>{c.startUrl}</Link></td>
                  <td><StatusText status={c.status} /></td>
                  <td className="tabular-nums">{c.pagesCrawled}</td>
                  <td className="text-muted">{ago(c.createdAt)}</td>
                  <td className="tabular-nums text-muted">{c.startedAt && c.finishedAt ? `${((c.finishedAt.getTime() - c.startedAt.getTime()) / 1000).toFixed(1)} s` : "–"}</td>
                  <td className="tabular-nums text-muted">{c.robotsStatus ?? "–"}</td>
                  <td className="tabular-nums text-muted">{c.sitemapUrls.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="No crawls yet">Start one from Websites.</Empty>}
    </>
  );
}
