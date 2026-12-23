import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { describeOp, getAdapterFactory, type PatchOp } from "@sitesense/adapters";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { hunks, lineDiff } from "@/lib/line-diff";
import { REMEDIATION_ACTION_TEXT, REMEDIATION_STATUS_TEXT } from "@/lib/remediation-status";
import { RemediationAction, ReviewRemediationForms } from "@/components/remediation-forms";
import { PageHeader, Panel } from "@/components/ui";

export const metadata = { title: "Change" };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : "");
type Brief = { checkId: string; severity: string; title: string; urls: string[] };
interface Verification { ok?: boolean; method?: string; differences?: string[]; regressions?: Brief[]; live?: { resolved: Brief[]; introduced: Brief[]; revealed?: Brief[] } | null; at?: string; before?: Brief[] }

function Diff({ before, after }: { before: string | null; after: string | null }) {
  const hs = hunks(lineDiff(before, after));
  if (before === null) return <p className="mb-1 text-[12px] text-muted">New file.</p>;
  return (
    <div className="overflow-x-auto rounded border border-line">
      <table className="w-full border-collapse font-mono text-[12px]">
        <caption className="sr-only">Lines removed and added</caption>
        <tbody>{hs.map((h, hi) => [
          hi > 0 ? <tr key={`gap-${hi}`}><td colSpan={3} className="bg-raised px-2 text-muted">...</td></tr> : null,
          ...h.lines.map((l, i) => (
            <tr key={`${hi}-${i}`} className={l.kind === "add" ? "bg-ok/10" : l.kind === "del" ? "bg-critical/10" : ""}>
              <td className="w-10 select-none px-1 text-right text-muted">{l.oldNo ?? ""}</td>
              <td className="w-10 select-none px-1 text-right text-muted">{l.newNo ?? ""}</td>
              <td className="whitespace-pre-wrap break-all px-2"><span className="select-none" aria-hidden="true">{l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}</span><span className="sr-only">{l.kind === "add" ? "Added: " : l.kind === "del" ? "Removed: " : ""}</span>{l.text}</td>
            </tr>
          )),
        ])}</tbody>
      </table>
    </div>
  );
}

const briefList = (xs: Brief[]) => <ul className="ml-4 list-disc">{xs.map((f, i) => <li key={i} className="break-words">{f.title} ({f.severity}){f.urls.length ? `: ${f.urls.join(", ")}` : ""}</li>)}</ul>;

export default async function RemediationDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  const r = await repo.getRemediation(d, s.workspace.id, id);
  if (!r) notFound();
  const [site, approvals, trail] = await Promise.all([repo.getWebsite(d, s.workspace.id, r.websiteId), repo.listRemediationApprovals(d, s.workspace.id, id), repo.remediationAuditTrail(d, s.workspace.id, id)]);
  const names = new Map<string, string>();
  for (const e of trail) if (e.actorKind === "user" && !names.has(e.actorId)) names.set(e.actorId, (await repo.userDisplayName(d, e.actorId)) ?? "a former member");
  const v = (r.verification ?? null) as Verification | null;
  const approver = s.can("remediation.approve");
  const canCancel = (["awaiting_approval", "approved", "applying", "verifying"] as string[]).includes(r.status) && (approver || (r.proposedByKind === "user" && r.proposedBy === s.user.id && s.can("project.write")));
  const who = (e: (typeof trail)[number]) => e.actorKind === "user" ? names.get(e.actorId) : e.actorKind === "api_key" ? "an API key" : e.actorKind === "agent" ? `agent ${e.actorId}` : e.actorId === "policy" ? "a policy rule" : "SiteSense";
  return (
    <>
      <PageHeader title={r.title} description={`${REMEDIATION_STATUS_TEXT[r.status]} · ${site ? new URL(site.url).host : "website removed"} · ${getAdapterFactory(r.adapter)?.label ?? r.adapter}`} />
      <p className="mb-2 text-[13px]"><Link href="/app/remediation" className="underline">All changes</Link></p>
      <p role="status" className="mb-4 text-[14px] font-medium">Status: {REMEDIATION_STATUS_TEXT[r.status]}{r.status === "approved" || r.status === "applying" || r.status === "verifying" || r.status === "rolling_back" ? ". Reload the page in a minute for the result." : "."}</p>
      {r.error && <p role="alert" className="mb-4 break-words rounded border border-critical/50 p-3 text-[13px] text-critical">{r.error}</p>}

      <Panel title="What changes" className="mb-5">
        <ul className="mb-3 ml-4 list-disc text-[13px]">{(r.ops as PatchOp[]).map((op, i) => <li key={i} className="break-words">{describeOp(op)}</li>)}</ul>
        {r.refused.length > 0 && <div className="mb-3 text-[13px]"><p className="font-medium">Not included:</p><ul className="ml-4 list-disc">{r.refused.map((x, i) => <li key={i} className="break-words">{describeOp(x.op as PatchOp)}: {x.reason}</li>)}</ul></div>}
        {r.notes.length > 0 && <ul className="mb-3 ml-4 list-disc text-[13px] text-muted">{r.notes.map((n, i) => <li key={i} className="break-words">{n}</li>)}</ul>}
        <div className="space-y-4">{r.edits.map((e) => (
          <section key={e.target} aria-label={`Changes to ${e.label}`}>
            <h3 className="mb-1 break-all font-mono text-[13px] font-medium">{e.label}</h3>
            <Diff before={e.before} after={e.after} />
          </section>
        ))}</div>
        <p className="mt-3 text-[12px] text-muted">Plan fingerprint <span className="break-all font-mono">{r.fingerprint}</span>. Proposed {fmt(r.createdAt)}.</p>
      </Panel>

      {r.status === "awaiting_approval" && (
        <Panel title="Review" className="mb-5">
          {approver ? <ReviewRemediationForms id={r.id} fingerprint={r.fingerprint} /> : <p className="text-[13px] text-muted">An owner or admin has to approve or reject this change. API keys and agents cannot approve changes.</p>}
        </Panel>
      )}
      {(canCancel || (r.status === "applied" && approver)) && (
        <Panel title="Change" className="mb-5">
          <div className="flex flex-wrap gap-4">
            {canCancel && <RemediationAction id={r.id} kind="cancel" />}
            {r.status === "applied" && approver && <div className="space-y-1"><RemediationAction id={r.id} kind="rollback" /><p className="text-[12px] text-muted">Restores the content from before the change, only if the site still holds exactly what SiteSense wrote.</p></div>}
          </div>
        </Panel>
      )}

      {v && (v.method || v.before) && (
        <Panel title="Verification" className="mb-5">
          <div className="space-y-2 text-[13px]">
            {v.method && <p>{v.ok ? "Passed" : "Did not pass"}: {v.method}{v.at ? `, ${fmt(new Date(v.at))}` : ""}.</p>}
            {!!v.differences?.length && <div><p className="font-medium">Differences from the plan</p><ul className="ml-4 list-disc">{v.differences.map((x, i) => <li key={i} className="break-words">{x}</li>)}</ul></div>}
            {!!v.regressions?.length && <div><p className="font-medium">New problems</p>{briefList(v.regressions)}</div>}
            {v.live && <>
              {v.live.resolved.length > 0 && <div><p className="font-medium">Audit findings resolved on the changed pages</p>{briefList(v.live.resolved)}</div>}
              {v.live.introduced.length > 0 && <div><p className="font-medium">Audit findings that appeared</p>{briefList(v.live.introduced)}</div>}
              {!!v.live.revealed?.length && <div><p className="font-medium">Found on pages that became indexable (they existed before; the audit skips noindex pages)</p>{briefList(v.live.revealed)}</div>}
              {!v.live.resolved.length && !v.live.introduced.length && !v.live.revealed?.length && <p className="text-muted">The audit of the changed pages found no difference.</p>}
            </>}
          </div>
        </Panel>
      )}

      <Panel title="Approvals" className="mb-5">
        {approvals.length ? <ul className="space-y-1 text-[13px]">{approvals.map((a) => <li key={a.id} className="break-words">{a.kind === "person" ? `${a.approverName} (${a.role})` : a.approverName} approved fingerprint <span className="font-mono">{a.fingerprint.slice(0, 12)}</span> on {fmt(a.createdAt)}{a.fingerprint !== r.fingerprint ? " (a different plan)" : ""}</li>)}</ul> : <p className="text-[13px] text-muted">No approvals. Nothing is written without one.</p>}
      </Panel>
      <Panel title="History">
        <ol className="space-y-1 text-[13px]">{trail.map((e) => <li key={e.id} className="break-words">{fmt(e.createdAt)}: {REMEDIATION_ACTION_TEXT[e.action] ?? e.action} ({who(e)})</li>)}</ol>
      </Panel>
    </>
  );
}
