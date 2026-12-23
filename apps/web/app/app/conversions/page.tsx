import Link from "next/link";
import { headers } from "next/headers";
import * as repo from "@sitesense/database";
import { describeStep, twoProportionTest } from "@sitesense/conversion-pilot";
import { funnelReport } from "@sitesense/conversion-pilot/ingest";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { AddExperimentForm, AddFunnelForm, AddGoalForm, ExperimentStatusForm, PurgeTrackingForm, TrackingSettingsForm } from "@/components/conversion-forms";
import { buttonClass, Empty, inputClass, labelClass, PageHeader, Panel, Provenance, Stat, StatusText } from "@/components/ui";
import { deleteExperimentAction, deleteFunnelAction, deleteGoalAction, enableTrackingAction } from "./actions";

export const metadata = { title: "Conversions" };
export const dynamic = "force-dynamic";

const PERIODS = [7, 30, 90] as const;
const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)} %`);

/** The address websites load the script from: SITESENSE_PUBLIC_URL, else this request's host. */
async function publicBase() {
  const env = process.env.SITESENSE_PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (env) return env;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${proto}://${host}`;
}

function Code({ children }: { children: string }) {
  return <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded border border-line bg-canvas p-3 font-mono text-[12px]">{children}</pre>;
}

export default async function ConversionsPage({ searchParams }: { searchParams: Promise<{ website?: string; days?: string }> }) {
  const q = await searchParams;
  const s = await requireSession();
  const d = await db();
  const sites = await repo.listWebsites(d, s.workspace.id);
  const header = <PageHeader title="Conversions" description="First-party analytics from SiteSense's own tracking script on your website: pageviews, custom events, goals, funnels and simple A/B experiments. No cookies, no IP addresses stored, nothing sent under Do Not Track or Global Privacy Control. Every number here was counted from events your website sent." />;
  if (!sites.length) return (<>{header}<Empty title="Connect a website first" action={<Link className={buttonClass.primary} href="/app/websites">Go to Websites</Link>}>Tracking belongs to one of your websites.</Empty></>);
  const website = sites.find((w) => w.id === q.website) ?? sites[0]!;
  const days = PERIODS.find((p) => String(p) === q.days) ?? 30;
  const picker = (
    <form method="get" className="mb-4 flex flex-wrap items-end gap-3">
      <div className="min-w-[200px] max-w-full"><label htmlFor="cv-site" className={labelClass}>Website</label>
        <select id="cv-site" name="website" defaultValue={website.id} className={inputClass}>{sites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}</select>
      </div>
      <div><label htmlFor="cv-days" className={labelClass}>Period</label>
        <select id="cv-days" name="days" defaultValue={String(days)} className={inputClass}>{PERIODS.map((p) => <option key={p} value={p}>Last {p} days</option>)}</select>
      </div>
      <button className={buttonClass.secondary} type="submit">Apply</button>
    </form>
  );
  const site = await repo.getConversionSite(d, s.workspace.id, website.id);
  if (!site) {
    return (
      <>{header}{picker}
        <Empty title="Tracking is off for this website" action={s.can("integration.manage")
          ? <form action={enableTrackingAction}><input type="hidden" name="websiteId" value={website.id} /><button className={buttonClass.primary} type="submit">Turn on tracking</button></form>
          : undefined}>
          {s.can("integration.manage")
            ? "Turning it on creates a site key and allows events from this website's own address. Nothing is collected until you add the script to your pages."
            : "An owner or admin can turn tracking on for this website."}
        </Empty>
      </>
    );
  }

  const period = { from: new Date(Date.now() - days * 86_400_000), to: new Date(Date.now() + 60_000) };
  const identified = site.identity !== "none";
  const [ov, goals, funnels, experiments] = await Promise.all([
    repo.conversionOverview(d, s.workspace.id, site.id, period),
    repo.listGoals(d, s.workspace.id, site.id),
    repo.listFunnels(d, s.workspace.id, site.id),
    repo.listExperiments(d, s.workspace.id, site.id),
  ]);
  const [goalRows, funnelRows, expRows] = await Promise.all([
    repo.goalCounts(d, s.workspace.id, site.id, goals, period),
    identified ? Promise.all(funnels.map(async (f) => ({ f, r: await funnelReport(d, s.workspace.id, f, period) }))) : Promise.resolve(funnels.map((f) => ({ f, r: null }))),
    Promise.all(experiments.map(async (e) => {
      const goal = goals.find((g) => g.id === e.goalId)!;
      const counts = await repo.experimentCounts(d, s.workspace.id, e, goal);
      return { e, goal, counts, test: twoProportionTest(counts[0]!, counts[1]!) };
    })),
  ]);
  const base = await publicBase();
  const snippet = `<script defer src="${base}/api/collect/script.js" data-site="${site.siteKey}"${identified ? ` data-identity="${site.identity}"` : ""}></script>`;
  const canWrite = s.can("project.write");

  return (
    <>
      {header}{picker}
      {!site.enabled && <p role="status" className="mb-4 rounded border border-medium/40 bg-medium/10 px-3 py-2 text-[13px] text-medium">Tracking is paused for this website: events are refused until it is turned on again in the settings below.</p>}

      <Panel title={`Last ${days} days`} className="mb-5">
        {ov.pageviews + ov.events === 0 ? (
          <p className="text-[13px] text-muted">No events received in this period. Add the script below to your pages; events appear here as soon as visitors load them.</p>
        ) : (
          <>
            <div className="-m-4 mb-3 grid grid-cols-2 divide-line border-b border-line sm:grid-cols-4 sm:divide-x">
              <Stat label="Pageviews" value={ov.pageviews.toLocaleString()} />
              <Stat label="Custom events" value={ov.events.toLocaleString()} />
              <Stat label="Visitors" value={identified ? ov.visitors.toLocaleString() : "not counted"} />
              <Stat label="Last event" value={ago(ov.lastAt)} />
            </div>
            {!identified && <p className="mb-3 text-[12px] text-muted">Visitors are not counted because visitor identification is off: without an id, SiteSense cannot tell one visitor from another.</p>}
            <div className="grid gap-4 lg:grid-cols-3">
              <div className="table-wrap"><table className="data"><caption className="sr-only">Top pages</caption><thead><tr><th>Page</th><th>Views</th></tr></thead>
                <tbody>{ov.pages.map((p) => <tr key={p.path}><td className="break-all font-mono text-[12px]">{p.path}</td><td className="tabular-nums">{p.n.toLocaleString()}</td></tr>)}</tbody></table></div>
              <div className="table-wrap"><table className="data"><caption className="sr-only">Referrers</caption><thead><tr><th>Referrer</th><th>Views</th></tr></thead>
                <tbody>{ov.referrers.length ? ov.referrers.map((r) => <tr key={r.host}><td className="break-all font-mono text-[12px]">{r.host}</td><td className="tabular-nums">{r.n.toLocaleString()}</td></tr>) : <tr><td colSpan={2} className="text-muted">No referrers from other sites.</td></tr>}</tbody></table></div>
              <div className="table-wrap"><table className="data"><caption className="sr-only">Custom events</caption><thead><tr><th>Event</th><th>Count</th></tr></thead>
                <tbody>{ov.topEvents.length ? ov.topEvents.map((e) => <tr key={e.name}><td className="break-all font-mono text-[12px]">{e.name}</td><td className="tabular-nums">{e.n.toLocaleString()}</td></tr>) : <tr><td colSpan={2} className="text-muted">No custom events.</td></tr>}</tbody></table></div>
            </div>
            <div className="mt-3"><Provenance source="sitesense.conversion-pilot" method="first-party tracking script" at={ov.lastAt ?? new Date()} certainty="verified" /></div>
          </>
        )}
      </Panel>

      <Panel title="Goals" className="mb-5">
        {goalRows.length ? (
          <div className="table-wrap mb-4"><table className="data">
            <thead><tr><th>Goal</th><th>Reached by</th><th>Conversions</th><th>Visitors who converted</th><th>Conversion rate</th>{canWrite && <th><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>{goalRows.map(({ goal, conversions, visitors }) => (
              <tr key={goal.id}>
                <td>{goal.name}</td>
                <td className="font-mono text-[12px]">{describeStep(goal)}</td>
                <td className="tabular-nums">{conversions.toLocaleString()}</td>
                <td className="tabular-nums">{identified ? visitors.toLocaleString() : "–"}</td>
                <td className="tabular-nums">{identified && ov.visitors > 0 ? pct(visitors / ov.visitors) : "–"}</td>
                {canWrite && <td><form action={deleteGoalAction} className="flex justify-end"><input type="hidden" name="goalId" value={goal.id} /><button className={buttonClass.ghost} type="submit" aria-label={`Delete goal ${goal.name}`}>Delete</button></form></td>}
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="mb-4 text-[13px] text-muted">No goals yet. A goal is a page (such as /thanks) or an event (such as signup) that counts as a conversion.</p>}
        {!identified && goalRows.length > 0 && <p className="mb-4 text-[12px] text-muted">Rates need visitor identification (session or local), so only conversion counts are shown.</p>}
        {canWrite && <AddGoalForm siteId={site.id} />}
      </Panel>

      <Panel title="Funnels" className="mb-5">
        {!identified && <p className="mb-3 text-[13px] text-muted">Funnels follow one visitor from step to step, so they need visitor identification (session or local). Funnels you add now show results once it is on.</p>}
        {funnelRows.map(({ f, r }) => (
          <div key={f.id} className="mb-4">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[13px] font-semibold">{f.name}</h3>
              {canWrite && <form action={deleteFunnelAction}><input type="hidden" name="funnelId" value={f.id} /><button className={buttonClass.ghost} type="submit" aria-label={`Delete funnel ${f.name}`}>Delete</button></form>}
            </div>
            <div className="table-wrap"><table className="data">
              <thead><tr><th>Step</th><th>Visitors</th><th>From the previous step</th><th>From the first step</th></tr></thead>
              <tbody>{f.steps.map((step, i) => {
                const row = r?.steps[i];
                return (
                  <tr key={i}>
                    <td className="font-mono text-[12px]">{i + 1}. {describeStep(step)}</td>
                    <td className="tabular-nums">{row ? row.visitors.toLocaleString() : "–"}</td>
                    <td className="tabular-nums">{row ? pct(row.fromPrevious) : "–"}</td>
                    <td className="tabular-nums">{row ? pct(row.fromFirst) : "–"}</td>
                  </tr>
                );
              })}</tbody>
            </table></div>
            {r?.truncated && <p className="mt-1 text-[12px] text-medium">Only the first {repo.FUNNEL_EVENT_LIMIT.toLocaleString()} events of the period were analysed. Choose a shorter period for exact numbers.</p>}
          </div>
        ))}
        {canWrite && <AddFunnelForm siteId={site.id} />}
      </Panel>

      <Panel title="Experiments" className="mb-5">
        {expRows.length ? (
          <div className="table-wrap mb-4"><table className="data">
            <thead><tr><th>Experiment</th><th>Goal</th><th>Status</th><th>Visitors (A, B)</th><th>Result</th>{canWrite && <th><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>{expRows.map(({ e, goal, counts, test }) => (
              <tr key={e.id}>
                <td><Link className="underline" href={`/app/conversions/experiments/${e.id}`}>{e.name}</Link><span className="block font-mono text-[11.5px] text-muted">{e.key}: {e.variants.join(" / ")}</span></td>
                <td>{goal.name}</td>
                <td><StatusText status={e.status} /></td>
                <td className="tabular-nums">{counts.map((c) => c.exposures.toLocaleString()).join(", ")}</td>
                <td className="text-[12.5px]">{test.state === "not-enough-data" ? "Not enough data yet" : test.state === "significant" ? `${test.difference > 0 ? "B" : "A"} converts better (p = ${test.pValue.toFixed(3)})` : `No significant difference (p = ${test.pValue.toFixed(2)})`}</td>
                {canWrite && (
                  <td><div className="flex flex-wrap justify-end gap-2">
                    {e.status === "draft" && <ExperimentStatusForm experimentId={e.id} to="running" />}
                    {e.status === "running" && <ExperimentStatusForm experimentId={e.id} to="stopped" />}
                    {e.status !== "running" && <form action={deleteExperimentAction}><input type="hidden" name="experimentId" value={e.id} /><button className={buttonClass.ghost} type="submit" aria-label={`Delete experiment ${e.name}`}>Delete</button></form>}
                  </div></td>
                )}
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="mb-4 text-[13px] text-muted">No experiments yet. An experiment shows each visitor one of two versions of something and compares how often each version reaches a goal.</p>}
        {!identified && <p className="mb-3 text-[12px] text-muted">Experiments can be prepared now but start only with visitor identification (session or local), so a visitor keeps seeing the same version.</p>}
        {canWrite && (goals.length ? <AddExperimentForm siteId={site.id} goals={goals.map((g) => ({ id: g.id, name: g.name }))} /> : <p className="text-[13px] text-muted">Add a goal first; an experiment is measured against one goal.</p>)}
      </Panel>

      <Panel title="Install on your website" className="mb-5">
        <p className="mb-2 text-[13px]">Add this tag to every page, inside <code className="font-mono">&lt;head&gt;</code>:</p>
        <Code>{snippet}</Code>
        <p className="mb-2 mt-3 text-[13px]">Count a click as an event with an attribute, or from your own code:</p>
        <Code>{`<button data-sitesense-event="signup">Sign up</button>\n<script>window.sitesense && sitesense.track("signup");</script>`}</Code>
        <p className="mb-2 mt-3 text-[13px]">Show a variant in an experiment (returns the visitor&apos;s variant and records the exposure):</p>
        <Code>{`var v = window.sitesense ? sitesense.variant("hero-headline", ["control", "bold"]) : "control";`}</Code>
        <p className="mt-3 text-[12px] text-muted">Site key: <span className="font-mono">{site.siteKey}</span>. The key is public; it only names this website. Events are accepted only from: <span className="font-mono">{site.allowedOrigins.join(", ")}</span>.</p>
      </Panel>

      {s.can("integration.manage") && (
        <>
          <Panel title="Tracking settings" className="mb-5">
            <TrackingSettingsForm siteId={site.id} enabled={site.enabled} identity={site.identity} origins={site.allowedOrigins} retentionDays={site.retentionDays} />
          </Panel>
          <Panel title="Delete collected data">
            <p className="mb-3 text-[13px] text-muted">Events older than {site.retentionDays} days are deleted automatically. To delete everything collected for this website now, for example after a visitor&apos;s request, use this.</p>
            <PurgeTrackingForm siteId={site.id} />
          </Panel>
        </>
      )}
    </>
  );
}
