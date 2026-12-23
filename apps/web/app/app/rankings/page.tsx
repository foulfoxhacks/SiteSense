import Link from "next/link";
import * as repo from "@sitesense/database";
import { RANK_DROP_THRESHOLD, RANK_MIN_IMPRESSIONS } from "@sitesense/autopilot";
import { addDays, detectMovements, movementWindows, positionHistory, type Movement } from "@sitesense/rank-sense";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { buttonClass, Empty, inputClass, labelClass, PageHeader, Panel, Provenance } from "@/components/ui";

export const metadata = { title: "Rankings" };
export const dynamic = "force-dynamic";

const pos = (v: number | null) => (v === null ? "–" : v.toFixed(1));
const HISTORY_DAYS = 28;

function MovementTable({ caption, rows, websiteId }: { caption: string; rows: Movement[]; websiteId: string }) {
  return (
    <div className="table-wrap"><table className="data">
      <caption className="sr-only">{caption}</caption>
      <thead><tr><th>Query</th><th>Position before</th><th>Position now</th><th>Change</th><th>Impressions (before, now)</th></tr></thead>
      <tbody>{rows.slice(0, 50).map((m) => (
        <tr key={m.query}>
          <td className="break-words"><Link className="underline" href={`/app/rankings?website=${websiteId}&query=${encodeURIComponent(m.query)}`}>{m.query}</Link></td>
          <td className="tabular-nums">{pos(m.previous.position)}</td>
          <td className="tabular-nums">{pos(m.current.position)}</td>
          <td className={`tabular-nums ${m.kind === "drop" ? "text-critical" : "text-ok"}`}>{m.kind === "drop" ? `${m.change.toFixed(1)} places lower` : `${Math.abs(m.change).toFixed(1)} places higher`}</td>
          <td className="tabular-nums">{m.previous.impressions.toLocaleString()}, {m.current.impressions.toLocaleString()}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

export default async function RankingsPage({ searchParams }: { searchParams: Promise<{ website?: string; query?: string }> }) {
  const q = await searchParams;
  const s = await requireSession();
  const d = await db();
  const sites = await repo.listWebsites(d, s.workspace.id);
  const site = sites.find((w) => w.id === q.website) ?? sites[0];
  const header = <PageHeader title="Rankings" description="Average positions in Google Search, as Google Search Console reported them for your queries. SiteSense does not scrape search results and does not track queries Search Console has not reported. A position is an average over all the searches where your site appeared; a lower number is better." />;
  if (!site) return (<>{header}<Empty title="Connect a website first" action={<Link className={buttonClass.primary} href="/app/websites">Go to Websites</Link>}>Rankings belong to one of your websites.</Empty></>);

  const picker = (
    <form method="get" className="mb-4 flex flex-wrap items-end gap-3">
      <div className="min-w-[200px] max-w-full"><label htmlFor="rk-site" className={labelClass}>Website</label>
        <select id="rk-site" name="website" defaultValue={site.id} className={inputClass}>{sites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}</select>
      </div>
      <button className={buttonClass.secondary} type="submit">Apply</button>
    </form>
  );

  const cov = await repo.gscCoverage(d, s.workspace.id, site.id);
  if (!cov.last || !cov.first) {
    const connected = (await repo.listIntegrations(d, s.workspace.id, "google-search-console")).some((c) => c.status !== "revoked");
    return (
      <>{header}{picker}
        <Empty title="No Search Console data yet" action={<Link className={buttonClass.primary} href="/app/settings/search-console">{connected ? "Go to Search Console" : "Connect Search Console"}</Link>}>
          {connected
            ? "Positions appear here after a Search Console sync has stored data for this website. Choose the property for this website; SiteSense then syncs it every day."
            : "Positions appear here after you connect Google Search Console. SiteSense then syncs it every day and tells you when queries drop."}
        </Empty>
      </>
    );
  }

  const w = movementWindows(cov.last, 7);
  const comparable = cov.first <= w.previous.from;
  const histFrom = addDays(cov.last, -(HISTORY_DAYS - 1));
  const [days, history] = await Promise.all([
    comparable ? repo.gscQueryDaily(d, s.workspace.id, site.id, w.previous.from, w.current.to) : Promise.resolve([]),
    q.query ? repo.gscQueryDaily(d, s.workspace.id, site.id, histFrom, cov.last, q.query) : Promise.resolve([]),
  ]);
  const moves = detectMovements(days, cov.last, { threshold: RANK_DROP_THRESHOLD, minImpressions: RANK_MIN_IMPRESSIONS });
  const drops = moves.filter((m) => m.kind === "drop");
  const gains = moves.filter((m) => m.kind === "gain");
  const points = q.query ? positionHistory(history, q.query, histFrom, cov.last) : [];

  return (
    <>
      {header}{picker}
      <div className="mb-4 space-y-1">
        <Provenance source="google.search-console" method="Search Analytics API, stored rows" at={cov.fetchedAt ?? new Date()} certainty="verified" />
        <p className="text-[12.5px] text-muted">
          {comparable
            ? <>Week {w.current.from} to {w.current.to} compared with {w.previous.from} to {w.previous.to} (the latest days SiteSense has data for). A query is listed when its average position moved by {RANK_DROP_THRESHOLD} or more places and it had at least {RANK_MIN_IMPRESSIONS} impressions in each week. After each Search Console sync, SiteSense sends one notification when queries dropped.</>
            : <>Comparing weeks needs data from {w.previous.from}; the first synced day is {cov.first}. Sync a longer range on the Search Console page.</>}
        </p>
      </div>

      {q.query && (
        <Panel title={`History: ${q.query}`} className="mb-5">
          <p className="mb-2 text-[12.5px] text-muted">Average position per day over all your pages, {histFrom} to {cov.last}. Days without impressions have no position. With few impressions a daily position is noisy.</p>
          {points.some((p) => p.impressions > 0) ? (
            <div className="table-wrap"><table className="data">
              <caption className="sr-only">Daily position for {q.query}</caption>
              <thead><tr><th>Date</th><th>Position</th><th>Impressions</th><th>Clicks</th></tr></thead>
              <tbody>{[...points].reverse().map((p) => <tr key={p.date}><td className="tabular-nums">{p.date}</td><td className="tabular-nums">{pos(p.position)}</td><td className="tabular-nums">{p.impressions.toLocaleString()}</td><td className="tabular-nums">{p.clicks.toLocaleString()}</td></tr>)}</tbody>
            </table></div>
          ) : <p className="text-[13px] text-muted">Search Console reported no impressions for this query in the last {HISTORY_DAYS} days of data.</p>}
        </Panel>
      )}

      <Panel title="Drops" className="mb-5">
        {drops.length ? <MovementTable caption="Queries that dropped" rows={drops} websiteId={site.id} /> : <p className="text-[13px] text-muted">{comparable ? "No query dropped by that much this week." : "Not enough data to compare yet."}</p>}
      </Panel>
      <Panel title="Gains">
        {gains.length ? <MovementTable caption="Queries that rose" rows={gains} websiteId={site.id} /> : <p className="text-[13px] text-muted">{comparable ? "No query rose by that much this week." : "Not enough data to compare yet."}</p>}
      </Panel>
    </>
  );
}
