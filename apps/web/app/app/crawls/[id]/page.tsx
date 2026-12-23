import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import type { CrawlPage } from "@sitesense/crawling";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { shortUrl } from "@/lib/format";
import { Empty, inputClass, PageHeader, Pagination, Provenance, StatusText } from "@/components/ui";

type SP = { q?: string; status?: string; sort?: string; dir?: string; offset?: string; page?: string };
const SORTS = ["url", "status", "words", "fetchMs", "depth"] as const;

export const metadata = { title: "Crawl" };

export default async function CrawlPageView({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SP> }) {
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  const s = await requireSession();
  const d = await db();
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const crawl = await repo.getCrawl(d, s.workspace.id, id);
  if (!crawl) notFound();
  const origin = new URL(crawl.startUrl).origin;
  const sort = (SORTS as readonly string[]).includes(sp.sort ?? "") ? (sp.sort as (typeof SORTS)[number]) : "url";
  const dir = sp.dir === "desc" ? "desc" : "asc";
  const offset = Math.max(0, Number(sp.offset) || 0);
  const status = ["ok", "redirect", "error", "blocked"].includes(sp.status ?? "") ? (sp.status as "ok") : undefined;
  const { rows, total } = await repo.listPages(d, s.workspace.id, id, { q: sp.q, status, sort, dir, limit: 50, offset });
  const href = (o: Partial<SP>) => {
    const p = new URLSearchParams(Object.entries({ q: sp.q, status: sp.status, sort, dir, ...o }).filter(([, v]) => v !== undefined && v !== "") as Array<[string, string]>);
    return `/app/crawls/${id}?${p}`;
  };
  const selected = sp.page ? await repo.getPage(d, s.workspace.id, id, sp.page) : null;
  const snap = selected?.snapshot as CrawlPage | undefined;
  const inlinks = selected ? await repo.linksTo(d, s.workspace.id, id, selected.url) : [];

  const Th = ({ col, label }: { col: (typeof SORTS)[number]; label: string }) => (
    <th aria-sort={sort === col ? (dir === "asc" ? "ascending" : "descending") : undefined}>
      <Link href={href({ sort: col, dir: sort === col && dir === "asc" ? "desc" : "asc", offset: undefined })} className="hover:text-fg">{label}{sort === col ? (dir === "asc" ? " ↑" : " ↓") : ""}</Link>
    </th>
  );

  return (
    <>
      <PageHeader title={`Crawl of ${shortUrl(crawl.startUrl)}`} crumbs={[{ href: "/app/crawls", label: "Crawl explorer" }]}
        description={<><StatusText status={crawl.status} />, {crawl.pagesCrawled} pages{crawl.stoppedReason === "budget" ? ", stopped at the page budget" : ""}. <Link className="text-accent hover:underline" href={`/app/audit?crawl=${id}`}>Audit findings</Link>, <Link className="text-accent hover:underline" href={`/app/duplicates?crawl=${id}`}>duplicates</Link>, <Link className="text-accent hover:underline" href={`/app/links?crawl=${id}`}>internal links</Link>.</>} />
      {crawl.error && <p className="mb-4 text-[13px] text-critical">Crawl error: {crawl.error}</p>}

      <form className="mb-3 flex flex-wrap items-end gap-2" action={`/app/crawls/${id}`}>
        <div className="w-72"><label htmlFor="q" className="sr-only">Filter by URL or title</label><input id="q" name="q" defaultValue={sp.q} placeholder="Filter by URL or title" className={inputClass} /></div>
        <label htmlFor="status" className="sr-only">Status</label>
        <select id="status" name="status" defaultValue={sp.status ?? ""} className={`${inputClass} w-44`}>
          <option value="">All statuses</option><option value="ok">2xx</option><option value="redirect">Redirects</option><option value="error">Errors</option><option value="blocked">Blocked by robots.txt</option>
        </select>
        <input type="hidden" name="sort" value={sort} /><input type="hidden" name="dir" value={dir} />
        <button className="h-8 rounded border border-line-strong px-3 text-[13px] hover:bg-raised" type="submit">Apply</button>
      </form>

      <div className={`grid grid-cols-1 [&>*]:min-w-0 gap-5 ${selected ? "xl:grid-cols-[1fr_440px]" : ""}`}>
        <div className="min-w-0">
          {rows.length ? (
            <div className="table-wrap">
              <table className="data">
                <thead><tr><Th col="url" label="URL" /><Th col="status" label="Status" /><th>Title</th><Th col="words" label="Words" /><Th col="depth" label="Depth" /><Th col="fetchMs" label="Fetch" /></tr></thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.id} className={selected?.url === p.url ? "bg-raised" : ""}>
                      <td className="min-w-[200px] max-w-[420px]"><Link className="break-all font-mono text-[12px] hover:underline" href={href({ page: p.url, offset: String(offset) })}>{shortUrl(p.url, origin)}</Link>
                        {p.status && p.status >= 300 && p.status < 400 && <p className="break-all font-mono text-[11px] text-muted">→ {shortUrl(p.finalUrl, origin)}</p>}</td>
                      <td className="tabular-nums">{p.blockedByRobots ? <span className="text-muted">robots.txt</span> : p.error ? <span className="text-critical" title={p.error}>error</span> : <span className={p.status! >= 400 ? "text-critical" : p.status! >= 300 ? "text-medium" : ""}>{p.status}</span>}</td>
                      <td className="max-w-[260px] truncate">{p.title ?? <span className="text-muted">–</span>}</td>
                      <td className="tabular-nums">{p.wordCount ?? "–"}</td>
                      <td className="tabular-nums">{p.depth}</td>
                      <td className="tabular-nums text-muted">{p.fetchMs} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty title="No pages match these filters" />}
          <Pagination total={total} limit={50} offset={offset} makeHref={(o) => href({ offset: String(o) })} />
        </div>

        {selected && snap && (
          <aside aria-label="Page details" className="min-w-0 space-y-4 rounded-md border border-line bg-surface p-4 text-[13px]">
            <div className="flex items-start justify-between gap-2">
              <h2 className="break-all font-mono text-[12.5px] font-medium">{selected.url}</h2>
              <Link href={href({ page: undefined, offset: String(offset) })} className="shrink-0 text-[12px] text-muted hover:text-fg">Close</Link>
            </div>
            <Provenance source="sitesense.crawler" method="HTTP fetch" at={selected.createdAt} certainty="verified" />
            {snap.redirectChain.length > 0 && (
              <div><h3 className="mb-1 font-medium">Redirect chain{snap.redirectLoop ? " (loop)" : ""}</h3>
                <ol className="space-y-0.5 font-mono text-[11.5px]">{snap.redirectChain.map((h, i) => <li key={i}>{h.status} {shortUrl(h.url, origin)} → {shortUrl(h.location ?? "", origin)}</li>)}</ol></div>
            )}
            {snap.extract && (
              <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-muted">Title</dt><dd>{snap.extract.title ?? "–"}</dd>
                <dt className="text-muted">Description</dt><dd>{snap.extract.metaDescription ?? "–"}</dd>
                <dt className="text-muted">Canonical</dt><dd className="break-all font-mono text-[11.5px]">{snap.extract.canonicals.join(", ") || "–"}</dd>
                <dt className="text-muted">Robots meta</dt><dd>{snap.extract.metaRobots ?? "–"}</dd>
                <dt className="text-muted">Language</dt><dd>{snap.extract.lang ?? "–"}</dd>
                <dt className="text-muted">H1</dt><dd>{snap.extract.h1.join(" | ") || "–"}</dd>
                <dt className="text-muted">Content words</dt><dd>{snap.extract.wordCount}</dd>
                <dt className="text-muted">Links out</dt><dd>{snap.extract.links.length}</dd>
                <dt className="text-muted">Images</dt><dd>{snap.extract.images.length} ({snap.extract.images.filter((i) => i.alt === null).length} without alt)</dd>
                <dt className="text-muted">Structured data</dt><dd>{snap.extract.structuredData.map((x) => (x.valid ? x.types.join(", ") || "no @type" : "invalid JSON")).join("; ") || "–"}</dd>
              </dl>
            )}
            <div><h3 className="mb-1 font-medium">Response headers kept</h3>
              <dl className="grid grid-cols-[1fr_1.4fr] gap-x-3 gap-y-0.5 font-mono text-[11.5px]">{Object.entries(snap.headers).flatMap(([k, v]) => [<dt key={k} className="break-all text-muted">{k}</dt>, <dd key={k + "v"} className="break-all">{v}</dd>])}</dl></div>
            <div><h3 className="mb-1 font-medium">Linked from ({inlinks.length})</h3>
              <ul className="max-h-48 space-y-0.5 overflow-y-auto font-mono text-[11.5px]">{inlinks.map((l) => <li key={l.id} className="break-all">{shortUrl(l.fromUrl, origin)}{l.nofollow ? " (nofollow)" : ""}</li>)}</ul></div>
          </aside>
        )}
      </div>
    </>
  );
}
