import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { describeStep, MIN_EXPOSURES_PER_VARIANT, MIN_OUTCOMES_PER_VARIANT, SIGNIFICANCE_LEVEL } from "@sitesense/conversion-pilot";
import { experimentReport } from "@sitesense/conversion-pilot/ingest";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ExperimentStatusForm } from "@/components/conversion-forms";
import { PageHeader, Panel, Provenance, StatusText } from "@/components/ui";

export const metadata = { title: "Experiment" };
export const dynamic = "force-dynamic";

const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(2)} %`);
const pts = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(2)} points`;

export default async function ExperimentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const rep = await experimentReport(d, s.workspace.id, id);
  if (!rep) notFound();
  const { experiment: e, goal, counts, test } = rep;
  const site = (await repo.listConversionSites(d, s.workspace.id)).find((x) => x.id === e.siteId);
  const website = site ? await repo.getWebsite(d, s.workspace.id, site.websiteId) : null;
  const [a, b] = counts as [typeof counts[0], typeof counts[0]];
  return (
    <>
      <PageHeader
        title={e.name}
        crumbs={[{ href: `/app/conversions${website ? `?website=${website.id}` : ""}`, label: "Conversions" }]}
        description={<>Key <span className="font-mono">{e.key}</span>, variants <span className="font-mono">{e.variants.join(" and ")}</span>, measured by the goal “{goal.name}” ({describeStep(goal)}). A visitor counts as converted when they reach the goal at or after the first time they saw the experiment.</>}
        actions={s.can("project.write") && e.status !== "stopped" ? <ExperimentStatusForm experimentId={e.id} to={e.status === "draft" ? "running" : "stopped"} /> : undefined}
      />
      <Panel title="Results" className="mb-5">
        <p className="mb-3 text-[13px]">Status: <StatusText status={e.status} />{e.startedAt && <> since {e.startedAt.toLocaleString()}</>}{e.stoppedAt && <>, stopped {e.stoppedAt.toLocaleString()}</>}</p>
        <div className="table-wrap mb-4"><table className="data">
          <thead><tr><th>Variant</th><th>Visitors</th><th>Converted</th><th>Conversion rate</th></tr></thead>
          <tbody>{counts.map((c, i) => (
            <tr key={c.variant}>
              <td className="font-mono text-[12.5px]">{i === 0 ? "A" : "B"}: {c.variant}</td>
              <td className="tabular-nums">{c.exposures.toLocaleString()}</td>
              <td className="tabular-nums">{c.conversions.toLocaleString()}</td>
              <td className="tabular-nums">{pct(c.exposures ? c.conversions / c.exposures : null)}</td>
            </tr>
          ))}</tbody>
        </table></div>
        {test.state === "not-enough-data" ? (
          <div role="status" className="rounded border border-line bg-raised p-3 text-[13px]">
            <p className="font-medium">Not enough data for a result yet.</p>
            <p className="mt-1 text-muted">SiteSense computes a result once each variant has at least {MIN_EXPOSURES_PER_VARIANT} visitors and at least {MIN_OUTCOMES_PER_VARIANT} visitors who converted and {MIN_OUTCOMES_PER_VARIANT} who did not. Below that the test is not reliable.</p>
            <ul className="mt-2 list-disc pl-5 text-muted">{test.reasons.map((r) => <li key={r}>{r}.</li>)}</ul>
          </div>
        ) : (
          <div role="status" className={`rounded border p-3 text-[13px] ${test.state === "significant" ? "border-ok/40 bg-ok/10" : "border-line bg-raised"}`}>
            <p className="font-medium">
              {test.state === "significant"
                ? `${test.difference > 0 ? `B (${b.variant})` : `A (${a.variant})`} converted better, and the difference is statistically significant at the ${SIGNIFICANCE_LEVEL * 100} % level.`
                : `No statistically significant difference at the ${SIGNIFICANCE_LEVEL * 100} % level.`}
            </p>
            <p className="mt-1">B minus A: {pts(test.difference)} (95 % confidence interval {pts(test.interval[0])} to {pts(test.interval[1])}); z = {test.z.toFixed(2)}, two-sided p = {test.pValue < 0.0001 ? "< 0.0001" : test.pValue.toFixed(4)}.</p>
            {test.state === "no-significant-difference" && <p className="mt-1 text-muted">This does not show that the variants perform the same: the difference may be smaller than this many visitors can detect.</p>}
          </div>
        )}
        <p className="mt-3 text-[12px] text-muted">Method: pooled two-proportion z-test, two-sided, B against A. Checking the result again and again while the experiment runs, and stopping as soon as it looks significant, makes a false result more likely: decide how many visitors you need before you start, and judge the result at that point.</p>
        <div className="mt-2"><Provenance source="sitesense.conversion-pilot" method="exposures and goal events from the first-party tracking script" at={new Date()} certainty="verified" /></div>
      </Panel>
      <Panel title="Code for your page">
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded border border-line bg-canvas p-3 font-mono text-[12px]">{`var variant = window.sitesense ? sitesense.variant(${JSON.stringify(e.key)}, ${JSON.stringify(e.variants)}) : ${JSON.stringify(e.variants[0])};\nif (variant === ${JSON.stringify(e.variants[1])}) {\n  // show version B\n}`}</pre>
        <p className="mt-2 text-[12px] text-muted">Pass the variants in this order. Visitors who send Do Not Track or Global Privacy Control, or whose browser blocks the script, always see {e.variants[0]} and are not counted.</p>
      </Panel>
    </>
  );
}
