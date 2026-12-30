import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { describeOp, getAdapterFactory, type PatchOp } from "@sitesense/adapters";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { hunks, lineDiff } from "@/lib/line-diff";
import { REMEDIATION_ACTION_TEXT, REMEDIATION_STATUS_TEXT } from "@/lib/remediation-status";
import { publicPreview, type PublicPreview, type SiteVerification } from "@/lib/remediation-view";
import { briefList, PREVIEW_STATE_LABEL, PreviewRecordLine, SiteCheck } from "@/components/remediation-verification";
import { RemediationAction, ReviewRemediationForms } from "@/components/remediation-forms";
import { PageHeader, Panel } from "@/components/ui";

export const metadata = { title: "Change" };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : "");
type Brief = { checkId: string; severity: string; title: string; urls: string[] };
type PageView = { title: string | null; description: string | null; canonical: string | null; robots: string | null; jsonLdTypes: string[] } | null;
interface PreviewView { status?: string; kind?: string; url?: string; expiresAt?: string; reason?: string; note?: string; at?: string; pagesBefore?: number; pagesAfter?: number; findingsBefore?: number; findingsAfter?: number; resolved?: Brief[]; introduced?: Brief[]; revealed?: Brief[]; pages?: Array<{ path: string; before: PageView; after: PageView }> }
const pageLine = (p: PageView) => p ? [p.title !== null ? `title "${p.title}"` : "no title", p.description ? `description "${p.description}"` : "no description", p.canonical ? `canonical ${p.canonical}` : "no canonical", p.robots ? `robots ${p.robots}` : null].filter(Boolean).join("; ") : "page not found";

function PreviewPanel({ p, record }: { p: PreviewView; record: PublicPreview | null }) {
  if (p.status === "queued") return <p className="text-[13px]">Preview queued {p.at ? fmt(new Date(p.at)) : ""}. Reload the page in a minute.</p>;
  if (p.status === "failed" || p.status === "unsupported") return <p role="alert" className="break-words text-[13px] text-critical">Preview {p.status === "failed" ? "failed" : "not available"}: {p.reason}</p>;
  if (p.kind === "source") return (
    <div className="space-y-2 text-[13px]">
      <p className="text-muted">{p.note}</p>
      <ul className="space-y-2">{(p.pages ?? []).map((x) => <li key={x.path} className="break-words"><span className="font-mono">{x.path}</span><br />Before: {pageLine(x.before)}<br />After: {pageLine(x.after)}</li>)}</ul>
    </div>
  );
  // The persistent record decides whether the copy is still served (a worker may have stopped or the preview expired).
  const live = record ? record.url !== null : p.expiresAt && new Date(p.expiresAt).getTime() > Date.now();
  const url = record?.url ?? p.url;
  const until = record?.expiresAt ?? p.expiresAt;
  return (
    <div className="space-y-2 text-[13px]">
      <p>Copy crawled before and after the change: {p.pagesBefore} and {p.pagesAfter} pages, {p.findingsBefore} and {p.findingsAfter} audit findings ({p.at ? fmt(new Date(p.at)) : ""}).</p>
      {live ? <p className="break-words">Open the copy with the change at <a className="underline" href={url} rel="noopener noreferrer">{url}</a> (on the computer running the SiteSense worker, until {fmt(new Date(until!))}).</p> : <p className="text-muted">The preview is not served now{record ? ` (${PREVIEW_STATE_LABEL[record.state]})` : ""}.</p>}
      {!!p.resolved?.length && <div><p className="font-medium">Resolved by the change</p>{briefList(p.resolved)}</div>}
      {!!p.introduced?.length && <div><p className="font-medium text-critical">New findings after the change</p>{briefList(p.introduced)}</div>}
      {!!p.revealed?.length && <div><p className="font-medium">Found on pages the audit could not check before (blocked, not reached or noindex): existing problems</p>{briefList(p.revealed)}</div>}
      {!p.resolved?.length && !p.introduced?.length && !p.revealed?.length && <p className="text-muted">The audit of the copy found no difference.</p>}
      <p className="text-[12px] text-muted">{p.note}</p>
    </div>
  );
}

interface Verification { ok?: boolean; method?: string; differences?: string[]; regressions?: Brief[]; live?: { resolved: Brief[]; introduced: Brief[]; revealed?: Brief[] } | null; at?: string; before?: Brief[]; site?: SiteVerification; afterRollback?: { checked?: boolean; clean?: boolean; reason?: string; regressionsRemaining?: Brief[] }; rollback?: { automatic: boolean; reason: string } }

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


export default async function RemediationDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  const r = await repo.getRemediation(d, s.workspace.id, id);
  if (!r) notFound();
  const [site, approvals, trail, previewRow] = await Promise.all([repo.getWebsite(d, s.workspace.id, r.websiteId), repo.listRemediationApprovals(d, s.workspace.id, id), repo.remediationAuditTrail(d, s.workspace.id, id), repo.latestPreviewFor(d, s.workspace.id, id)]);
  const record = previewRow ? publicPreview(previewRow) : null;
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
      {(["awaiting_approval", "approved"].includes(r.status) && r.adapter !== "wordpress") || r.preview ? (
        <Panel title="Preview on a copy" className="mb-5">
          <div className="space-y-3">
            {record && <PreviewRecordLine r={record} />}
            {r.preview ? <PreviewPanel p={r.preview as PreviewView} record={record} /> : <p className="text-[13px] text-muted">Copies the project into SiteSense's data folder, crawls and audits the copy, applies this change to the copy, and audits it again. The real site is not touched.</p>}
            {["awaiting_approval", "approved"].includes(r.status) && r.adapter !== "wordpress" && s.can("project.write") && <RemediationAction id={r.id} kind="preview" />}
          </div>
        </Panel>
      ) : null}
      {r.adapter === "wordpress" && r.status === "awaiting_approval" && <p className="mb-5 text-[13px] text-muted">Previews of WordPress changes need a staging site: connect the staging site as its own website and propose the change there first.</p>}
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
              {!!v.live.revealed?.length && <div><p className="font-medium">Found on pages the audit could not check before (blocked, not reached or noindex): existing problems</p>{briefList(v.live.revealed)}</div>}
              {!v.live.resolved.length && !v.live.introduced.length && !v.live.revealed?.length && <p className="text-muted">The audit of the changed pages found no difference.</p>}
            </>}
            {v.site && <SiteCheck s={v.site} after={v.afterRollback} />}
            {v.rollback && !v.rollback.automatic && <p role="alert" className="break-words text-critical">Not rolled back automatically: {v.rollback.reason}. The change is still on the site.</p>}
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
