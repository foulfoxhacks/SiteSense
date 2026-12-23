import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { topicOverlap, type TopicRow } from "@sitesense/competitor-graph";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ownTopicPages, observedIn } from "@/lib/competitors";
import { shortUrl } from "@/lib/format";
import { buttonClass, Empty, PageHeader, Panel, StatusText } from "@/components/ui";
import { crawlCompetitorNow } from "../../actions";

export const metadata = { title: "Competitor" };
export const dynamic = "force-dynamic";

function TopicTable({ rows, caption, show }: { rows: TopicRow[]; caption: string; show: Array<"own" | "competitor"> }) {
  if (!rows.length) return <p className="text-[13px] text-muted">None found.</p>;
  return (
    <div className="table-wrap">
      <table className="data">
        <caption className="sr-only">{caption}</caption>
        <thead><tr><th>Topic</th>{show.includes("own") && <th>Your pages</th>}{show.includes("competitor") && <th>Their pages</th>}</tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.term}><td>{r.term}</td>{show.includes("own") && <td className="tabular-nums">{r.ownPages}</td>}{show.includes("competitor") && <td className="tabular-nums">{r.competitorPages}</td>}</tr>
        ))}</tbody>
      </table>
    </div>
  );
}

export default async function CompetitorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const s = await requireSession();
  const d = await db();
  const c = await repo.getCompetitor(d, s.workspace.id, id);
  if (!c) notFound();
  const site = await repo.getWebsite(d, s.workspace.id, c.websiteId);
  const run = await repo.latestCompetitorCrawl(d, s.workspace.id, c.id);
  const lastAttempt = (await repo.listCompetitorCrawls(d, s.workspace.id, c.id, 1))[0];
  const pages = run ? await repo.listCompetitorPages(d, s.workspace.id, run.id) : [];
  const own = site ? await ownTopicPages(d, s.workspace.id, site.id) : { crawl: null, pages: [] };
  const overlap = run && own.pages.length ? topicOverlap(own.pages, pages.filter((p) => p.terms.length).map((p) => ({ url: p.finalUrl, terms: p.terms })), { limit: 25 }) : null;
  const links = await repo.listBacklinks(d, s.workspace.id, { sourceKind: "competitor", sourceId: c.id });
  const host = new URL(c.url).host;
  const origin = new URL(c.url).origin;
  return (
    <>
      <PageHeader title={c.label || host} crumbs={[{ href: "/app/competitors", label: "Competitors" }]}
        description={<>Compared with <span className="font-mono">{site?.url ?? "a removed website"}</span>. Budget {c.crawlMaxPages.toLocaleString()} pages, depth {c.crawlMaxDepth}, {c.crawlDelayMs} ms between requests.</>}
        actions={s.can("crawl.run") && <form action={crawlCompetitorNow}><input type="hidden" name="competitorId" value={c.id} /><button className={buttonClass.primary} type="submit">Crawl now</button></form>} />
      {lastAttempt && lastAttempt.status !== "succeeded" && (
        <p className="mb-4 text-[13px]">Latest attempt: <StatusText status={lastAttempt.status} />{lastAttempt.error && <span className="text-critical"> {lastAttempt.error}</span>}</p>
      )}
      {!run ? <Empty title="Not crawled yet">Choose Crawl now. The inventory, shared topics and links to your site appear after the first successful crawl.</Empty> : (
        <>
          <p className="mb-4 text-[12px] text-muted">{observedIn(host, run.startedAt)}: {run.pagesCrawled.toLocaleString()} pages{run.stoppedReason === "budget" ? ", stopped at the page budget" : ""}.</p>
          <Panel title="Topics" className="mb-5">
            {!overlap ? <p className="text-[13px] text-muted">{own.crawl ? "Your latest crawl has no HTML pages to compare." : <>Crawl <Link className="underline" href={site ? `/app/websites/${site.id}` : "/app/websites"}>your website</Link> to compare topics.</>}</p> : (
              <>
                <p className="mb-3 max-w-[80ch] text-[12.5px] text-muted">Topics are the most prominent words and phrases of each page (title and h1 count three times). Counts are pages, from your crawl of {overlap.ownPages} pages and theirs of {overlap.competitorPages}. They say nothing about search demand.</p>
                <div className="grid gap-4 lg:grid-cols-3">
                  <div><h3 className="mb-2 text-[13px] font-semibold">Shared</h3><TopicTable rows={overlap.shared} caption="Topics on both sites" show={["own", "competitor"]} /></div>
                  <div><h3 className="mb-2 text-[13px] font-semibold">Only theirs</h3><TopicTable rows={overlap.competitorOnly} caption="Topics on two or more of their pages and none of yours" show={["competitor"]} /></div>
                  <div><h3 className="mb-2 text-[13px] font-semibold">Only yours</h3><TopicTable rows={overlap.ownOnly} caption="Topics on two or more of your pages and none of theirs" show={["own"]} /></div>
                </div>
              </>
            )}
          </Panel>
          <Panel title={`Links from ${host} to your site`} className="mb-5">
            {links.length ? (
              <div className="table-wrap"><table className="data">
                <caption className="sr-only">Links from this competitor to your website</caption>
                <thead><tr><th>Their page</th><th>Your page</th><th>Anchor text</th><th>Type</th><th>State</th></tr></thead>
                <tbody>{links.map((l) => (
                  <tr key={l.id}>
                    <td className="break-all font-mono text-[12px]">{shortUrl(l.sourceUrl, origin)}</td>
                    <td className="break-all font-mono text-[12px]">{shortUrl(l.targetUrl)}</td>
                    <td>{l.anchorText ?? <span className="text-muted">none</span>}</td>
                    <td>{l.nofollow ? "nofollow" : "followed"}</td>
                    <td>{l.lostAt ? <span className="text-medium">gone since {l.lostAt.toLocaleDateString("en-GB", { timeZone: "UTC" })}</span> : <span className="text-ok">present</span>}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            ) : <p className="text-[13px] text-muted">No links to your site on the pages crawled.</p>}
          </Panel>
          <Panel title="Page inventory">
            <div className="table-wrap"><table className="data">
              <caption className="sr-only">Pages found on this competitor</caption>
              <thead><tr><th>Page</th><th>Status</th><th>Title</th><th>Words</th></tr></thead>
              <tbody>{pages.map((p) => (
                <tr key={p.id}>
                  <td className="break-all font-mono text-[12px]">{shortUrl(p.url, origin)}</td>
                  <td className="tabular-nums">{p.blockedByRobots ? <span className="text-muted">robots.txt</span> : p.error ? <span className="text-critical">error</span> : p.status ?? "–"}</td>
                  <td>{p.title ?? <span className="text-muted">–</span>}</td>
                  <td className="tabular-nums">{p.wordCount ?? "–"}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </Panel>
        </>
      )}
    </>
  );
}
