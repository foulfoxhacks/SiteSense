import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { rendererStatus } from "@sitesense/renderer";
import { buttonClass, Empty, PageHeader, Panel, StatusText } from "@/components/ui";
import { RenderingForm } from "@/components/forms";
import { crawlNow } from "../../actions";

export const metadata = { title: "Website" };
export const dynamic = "force-dynamic";

/** Starting Chromium to check is slow; the answer is kept for 10 minutes per server process. */
let renderCheck: { at: number; status: Awaited<ReturnType<typeof rendererStatus>> } | null = null;
async function renderingAvailability() {
  if (!renderCheck || Date.now() - renderCheck.at > 600_000) renderCheck = { at: Date.now(), status: await rendererStatus() };
  return renderCheck.status;
}

export default async function WebsitePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const site = await repo.getWebsite(d, s.workspace.id, id);
  if (!site) notFound();
  const crawls = await repo.listCrawls(d, s.workspace.id, id, 50);
  const render = await renderingAvailability();
  const counts = await Promise.all(crawls.map(async (c) => (c.status === "succeeded" ? (await repo.listFindings(d, s.workspace.id, c.id)).reduce((m, f) => ({ ...m, [f.state]: (m[f.state] ?? 0) + 1 }), {} as Record<string, number>) : null)));
  return (
    <>
      <PageHeader title={site.url} crumbs={[{ href: "/app/websites", label: "Websites" }]}
        description={`Budget ${site.crawlMaxPages} pages, depth ${site.crawlMaxDepth}, ${site.crawlDelayMs} ms between requests. ${site.recrawlIntervalHours ? `Recrawled every ${site.recrawlIntervalHours} hours.` : "Crawled on demand."}`}
        actions={s.can("crawl.run") && <form action={crawlNow}><input type="hidden" name="websiteId" value={site.id} /><button className={buttonClass.primary} type="submit">Crawl now</button></form>} />
      {crawls.length ? (
        <div className="table-wrap">
          <table className="data">
            <caption className="sr-only">Crawl history</caption>
            <thead><tr><th>Started</th><th>Status</th><th>Pages</th><th>Rendered</th><th>Stopped because</th><th>New findings</th><th>Persisting</th><th>Resolved</th></tr></thead>
            <tbody>
              {crawls.map((c, i) => (
                <tr key={c.id}>
                  <td><Link className="hover:underline" href={`/app/crawls/${c.id}`}>{c.createdAt.toLocaleString()}</Link> <span className="text-muted">({ago(c.createdAt)})</span></td>
                  <td><StatusText status={c.status} />{c.error && <p className="text-[12px] text-critical">{c.error}</p>}</td>
                  <td className="tabular-nums">{c.pagesCrawled}</td>
                  <td className="text-muted">{renderedText(c.rendering as RenderInfo | null)}</td>
                  <td className="text-muted">{c.stoppedReason === "budget" ? "page budget reached" : c.stoppedReason ?? "–"}</td>
                  <td className="tabular-nums">{counts[i]?.new ?? "–"}</td>
                  <td className="tabular-nums">{counts[i]?.persisting ?? "–"}</td>
                  <td className="tabular-nums text-ok">{counts[i]?.resolved ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="Not crawled yet">Choose Crawl now to run the first crawl and audit.</Empty>}
      <Panel title="JavaScript rendering" className="mt-5">
        <p className="mb-3 text-[13px] text-muted">
          Off by default. When on, the first pages of each crawl are opened in headless Chromium after they are fetched, so content and links that scripts add are audited too. Every request the browser makes goes through the same address checks as the crawler. Images, media and fonts are skipped. Each rendered page counts against the render_pages budget.
        </p>
        <p className={`mb-3 text-[13px] ${render.available ? "text-ok" : "text-medium"}`} role="status">
          {render.available ? `Available on this server (Chromium ${render.browserVersion}).` : `Not available on this server: ${render.reason}. Crawls still run and parse pages as fetched.`}
        </p>
        {s.can("project.write") ? <RenderingForm websiteId={site.id} renderJs={site.renderJs} renderMaxPages={site.renderMaxPages} /> : <p className="text-[13px]">{site.renderJs ? `On, up to ${site.renderMaxPages} pages per crawl.` : "Off."}</p>}
      </Panel>
    </>
  );
}

type RenderInfo = { requested: boolean; available: boolean; reason?: string; rendered: number; failed: number };
function renderedText(r: RenderInfo | null) {
  if (!r) return "–";
  if (!r.available) return "unavailable";
  return r.failed ? `${r.rendered} (${r.failed} failed)` : String(r.rendered);
}
