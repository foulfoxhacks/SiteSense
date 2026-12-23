import Link from "next/link";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { resolveCrawl } from "@/lib/crawl-select";
import { shortUrl } from "@/lib/format";
import { CrawlPicker } from "@/components/crawl-picker";
import { Empty, PageHeader, Panel } from "@/components/ui";

export const metadata = { title: "Duplicate content" };

export default async function DuplicatesPage({ searchParams }: { searchParams: Promise<{ crawl?: string }> }) {
  const sp = await searchParams;
  const s = await requireSession();
  const d = await db();
  const { crawl, crawls } = await resolveCrawl(d, s.workspace.id, sp.crawl);
  if (!crawl) return (<><PageHeader title="Duplicate content" /><Empty title="No completed crawl yet" /></>);
  const [clusters, stats] = await Promise.all([repo.listClusters(d, s.workspace.id, crawl.id), repo.listPageStats(d, s.workspace.id, crawl.id)]);
  const origin = new URL(crawl.startUrl).origin;
  const analysed = stats.filter((x) => !x.skipped);
  const avg = analysed.length ? analysed.reduce((a, b) => a + b.duplicatePercent, 0) / analysed.length : 0;
  return (
    <>
      <PageHeader title="Duplicate content" description="Navigation, headers, footers and other blocks repeated across most pages are excluded first, so shared site chrome is not counted as duplication. Pages are compared with 5-word shingles; near duplicates are confirmed by exact Jaccard similarity."
        actions={<CrawlPicker crawls={crawls} current={crawl.id} path="/app/duplicates" />} />
      <p className="mb-4 text-[13px] text-muted">{analysed.length} pages analysed, {stats.length - analysed.length} skipped. Average duplicated share of content: {avg.toFixed(1)}%. {clusters.length} duplicate cluster{clusters.length === 1 ? "" : "s"}.</p>

      <Panel title="Duplicate clusters" className="mb-5">
        {clusters.length ? (
          <ul className="-my-2 divide-y divide-line">
            {clusters.map((c) => (
              <li key={c.id} className="py-3">
                <p className="text-[13px]"><span className="font-medium capitalize">{c.kind}</span> duplicates, {c.urls.length} pages, highest similarity {(c.maxSimilarity * 100).toFixed(0)}%</p>
                <p className="text-[12px] text-muted">Suggested canonical: <span className="font-mono text-fg">{shortUrl(c.canonicalCandidate, origin)}</span> ({c.canonicalReason}). SiteSense never merges pages automatically.</p>
                <ul className="mt-1 font-mono text-[12px]">{c.urls.map((u) => <li key={u}><Link className="hover:underline" href={`/app/crawls/${crawl.id}?page=${encodeURIComponent(u)}`}>{shortUrl(u, origin)}</Link>{u === c.canonicalCandidate && <span className="ml-2 font-sans text-[11px] text-accent">canonical candidate</span>}</li>)}</ul>
              </li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">No exact or near-duplicate pages were found.</p>}
      </Panel>

      <div className="table-wrap">
        <table className="data">
          <caption className="sr-only">Per-page duplicate share</caption>
          <thead><tr><th>Page</th><th>Duplicate share</th><th>Matching words</th><th>Unique content words</th><th>Note</th></tr></thead>
          <tbody>
            {stats.map((p) => (
              <tr key={p.id}>
                <td className="min-w-[200px] max-w-[480px] break-all font-mono text-[12px]">{shortUrl(p.url, origin)}</td>
                <td>
                  <div className="flex items-center gap-2">
                    <span className="w-12 tabular-nums">{p.duplicatePercent.toFixed(1)}%</span>
                    <svg aria-hidden="true" className="h-1.5 w-24 overflow-hidden rounded bg-raised" viewBox="0 0 100 1" preserveAspectRatio="none"><rect className="fill-medium" width={Math.min(100, Math.max(0, p.duplicatePercent))} height="1" /></svg>
                  </div>
                </td>
                <td className="tabular-nums">{p.matchedWords}</td>
                <td className="tabular-nums">{p.contentWords}</td>
                <td className="text-[12px] text-muted">{p.skipped ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[12px]"><a className="text-accent hover:underline" href={`/api/v1/crawls/${crawl.id}/sitemap.xml`}>Download an XML sitemap of this crawl's indexable pages</a></p>
    </>
  );
}
