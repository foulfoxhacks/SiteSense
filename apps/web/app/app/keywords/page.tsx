import Link from "next/link";
import * as repo from "@sitesense/database";
import type { Change, Metrics } from "@sitesense/keyword-brain";
import { keywordReport, REPORT_DAYS } from "@sitesense/keyword-brain/report";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { shortUrl } from "@/lib/format";
import { buttonClass, Empty, inputClass, labelClass, PageHeader, Panel, Provenance, Stat } from "@/components/ui";

export const metadata = { title: "Keywords" };
export const dynamic = "force-dynamic";

const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)} %`);
const pos = (v: number | null) => (v === null ? "–" : v.toFixed(1));
const signed = (v: number | null, digits = 0) => (v === null ? "–" : `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v).toFixed(digits)}`);
const LIMIT = 50;

function ChangeCells({ c, withPrevious }: { c: Change; withPrevious: boolean }) {
  const m = c.current;
  return (
    <>
      <td className="tabular-nums">{m ? m.clicks.toLocaleString() : 0}{withPrevious && <span className="block text-[11.5px] text-muted">{c.status === "new" ? "new" : signed(c.clicksDelta)}</span>}</td>
      <td className="tabular-nums">{m ? m.impressions.toLocaleString() : 0}{withPrevious && <span className="block text-[11.5px] text-muted">{c.status === "new" ? "new" : signed(c.impressionsDelta)}</span>}</td>
      <td className="tabular-nums">{pct(m?.ctr ?? null)}</td>
      <td className="tabular-nums">{pos(m?.position ?? null)}{withPrevious && c.positionDelta !== null && <span className={`block text-[11.5px] ${c.positionDelta > 0.05 ? "text-critical" : c.positionDelta < -0.05 ? "text-ok" : "text-muted"}`}>{signed(c.positionDelta, 1)}</span>}</td>
    </>
  );
}

function totalsDelta(cur: Metrics, prev: Metrics | null, k: "clicks" | "impressions") {
  return prev ? ` (${signed(cur[k] - prev[k])})` : "";
}

export default async function KeywordsPage({ searchParams }: { searchParams: Promise<{ website?: string; days?: string }> }) {
  const q = await searchParams;
  const s = await requireSession();
  const d = await db();
  const sites = await repo.listWebsites(d, s.workspace.id);
  const site = sites.find((w) => w.id === q.website) ?? sites[0];
  const days = (REPORT_DAYS as readonly number[]).includes(Number(q.days)) ? Number(q.days) : 28;
  const connected = (await repo.listIntegrations(d, s.workspace.id, "google-search-console")).some((c) => c.status !== "revoked");
  const report = site ? await keywordReport(d, s.workspace.id, site.id, days) : null;

  const header = <PageHeader title="Keywords" description="Search queries and pages as Google Search Console reported them: clicks, impressions, CTR and average position. Every number is a sum or an impression-weighted average of observed data. SiteSense shows no search volumes, keyword difficulty or traffic estimates." />;
  if (!site) return (<>{header}<Empty title="Connect a website first" action={<Link className={buttonClass.primary} href="/app/websites">Go to Websites</Link>}>Keyword data belongs to one of your websites.</Empty></>);

  const picker = (
    <form method="get" className="mb-4 flex flex-wrap items-end gap-3">
      <div className="min-w-[200px] max-w-full"><label htmlFor="kw-site" className={labelClass}>Website</label>
        <select id="kw-site" name="website" defaultValue={site.id} className={inputClass}>{sites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}</select>
      </div>
      <div><label htmlFor="kw-days" className={labelClass}>Period</label>
        <select id="kw-days" name="days" defaultValue={String(days)} className={inputClass}>{REPORT_DAYS.map((n) => <option key={n} value={n}>Last {n} days with data</option>)}</select>
      </div>
      <button className={buttonClass.secondary} type="submit">Apply</button>
    </form>
  );

  if (!report) {
    return (
      <>{header}{picker}
        <Empty title="No Search Console data yet" action={<Link className={buttonClass.primary} href="/app/settings/search-console">{connected ? "Go to Search Console" : "Connect Search Console"}</Link>}>
          {connected
            ? "Keyword data appears here after a Search Console sync has stored rows for this website. Choose the property for this website and select Sync now."
            : "Keyword data appears here after you connect Google Search Console and sync it. Nothing is shown until then, because SiteSense does not estimate keyword data."}
        </Empty>
      </>
    );
  }

  const r = report;
  const withPrev = r.previous !== null;
  const t = r.totals;
  return (
    <>
      {header}{picker}
      <div className="mb-4 space-y-1">
        <Provenance source="google.search-console" method={`Search Analytics API${r.properties.length ? ` (${r.properties.join(", ")})` : ""}`} at={r.coverage.fetchedAt ?? new Date()} certainty="verified" />
        <p className="text-[12.5px] text-muted">
          {r.current.from} to {r.current.to} (Pacific Time, the latest {days} days SiteSense has data for).{" "}
          {withPrev ? <>Compared with {r.previous!.from} to {r.previous!.to}.</> : <>No comparison: SiteSense has no data for the {days} days before ({r.coverage.first} is the first day synced).</>}
          {!r.current.complete && <> Data starts on {r.coverage.first}, so this period is only partly covered.</>}
          {" "}Totals count only the queries Google reported, not anonymized ones.
        </p>
      </div>
      <div className="mb-5 grid grid-cols-2 divide-x divide-line rounded border border-line md:grid-cols-4">
        <Stat label={`Clicks${totalsDelta(t.current, t.previous, "clicks")}`} value={t.current.clicks.toLocaleString()} />
        <Stat label={`Impressions${totalsDelta(t.current, t.previous, "impressions")}`} value={t.current.impressions.toLocaleString()} />
        <Stat label="CTR" value={pct(t.current.ctr)} />
        <Stat label={`Average position${t.previous?.position != null && t.current.position != null ? ` (${signed(t.current.position - t.previous.position, 1)})` : ""}`} value={pos(t.current.position)} />
      </div>

      <Panel title="Queries" className="mb-5">
        <p className="mb-2 text-[12.5px] text-muted">Top {Math.min(LIMIT, r.queries.length)} of {r.queries.length.toLocaleString()} queries by clicks. Google leaves out anonymized queries, so query totals add up to less than the site total.{withPrev && " Small numbers under each value are the change from the previous period."}</p>
        <div className="table-wrap"><table className="data">
          <caption className="sr-only">Queries</caption>
          <thead><tr><th>Query</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead>
          <tbody>{r.queries.filter((c) => c.current).slice(0, LIMIT).map((c) => <tr key={c.key}><td className="break-words">{c.key}</td><ChangeCells c={c} withPrevious={withPrev} /></tr>)}</tbody>
        </table></div>
        {withPrev && r.queries.some((c) => c.status === "gone") && <p className="mt-2 text-[12.5px] text-muted">{r.queries.filter((c) => c.status === "gone").length.toLocaleString()} queries had impressions in the previous period and none in this one.</p>}
      </Panel>

      <Panel title="Striking distance" className="mb-5">
        <p className="mb-2 text-[12.5px] text-muted">Queries with an average position from 8 to 20 and at least 20 impressions: just below or past the first page of results. Sorted by impressions.</p>
        {r.striking.length ? (
          <div className="table-wrap"><table className="data">
            <caption className="sr-only">Striking-distance queries</caption>
            <thead><tr><th>Query</th><th>Position</th><th>Impressions</th><th>Clicks</th><th>Page with most impressions</th></tr></thead>
            <tbody>{r.striking.slice(0, LIMIT).map((x) => (
              <tr key={x.key}><td className="break-words">{x.key}</td><td className="tabular-nums">{pos(x.position)}</td><td className="tabular-nums">{x.impressions.toLocaleString()}</td><td className="tabular-nums">{x.clicks.toLocaleString()}</td><td className="break-all font-mono text-[12px]">{shortUrl(x.topPage)}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No query in this period is at position 8 to 20 with 20 or more impressions.</p>}
      </Panel>

      <Panel title="Pages competing for the same query" className="mb-5">
        <p className="mb-2 text-[12.5px] text-muted">Queries with at least 50 impressions where two or more of your pages each got at least 10 % of them (and 10 or more impressions). Google may show different pages from one day to the next.</p>
        {r.cannibal.length ? (
          <div className="table-wrap"><table className="data">
            <caption className="sr-only">Queries with competing pages</caption>
            <thead><tr><th>Query</th><th>Impressions</th><th>Pages (share of impressions, position)</th></tr></thead>
            <tbody>{r.cannibal.slice(0, 30).map((x) => (
              <tr key={x.query}><td className="break-words">{x.query}</td><td className="tabular-nums">{x.impressions.toLocaleString()}</td>
                <td><ul className="space-y-0.5">{x.pages.map((p) => <li key={p.key} className="text-[12.5px]"><span className="break-all font-mono text-[12px]">{shortUrl(p.key)}</span> <span className="text-muted">{Math.round(p.share * 100)} %, position {pos(p.position)}</span></li>)}</ul></td></tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No query in this period has two or more pages with a meaningful share of its impressions.</p>}
      </Panel>

      <Panel title="Pages">
        <p className="mb-2 text-[12.5px] text-muted">Top {Math.min(LIMIT, r.pages.length)} of {r.pages.length.toLocaleString()} pages by clicks, counted over the queries Google reported.</p>
        <div className="table-wrap"><table className="data">
          <caption className="sr-only">Pages</caption>
          <thead><tr><th>Page</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead>
          <tbody>{r.pages.filter((c) => c.current).slice(0, LIMIT).map((c) => <tr key={c.key}><td className="break-all font-mono text-[12px]">{shortUrl(c.key)}</td><ChangeCells c={c} withPrevious={withPrev} /></tr>)}</tbody>
        </table></div>
      </Panel>
    </>
  );
}
