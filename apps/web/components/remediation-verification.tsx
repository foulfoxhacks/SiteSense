/**
 * The remediation page's site-level verification and preview-state sections (Phase E3). Plain server
 * components: headings, lists and text, nothing conveyed by colour alone; long URLs wrap.
 */
import { SCOPE_REASON_TEXT, siteScopeSentence, type Brief, type PublicPreview, type SiteVerification } from "@/lib/remediation-view";

const fmt = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const briefList = (xs: Brief[]) => <ul className="ml-4 list-disc">{xs.map((f, i) => <li key={i} className="break-words">{f.title} ({f.severity}){f.urls.length ? `: ${f.urls.join(", ")}` : ""}</li>)}</ul>;

export function PreviewRecordLine({ r }: { r: PublicPreview }) {
  return <p className="break-words text-[13px]" data-testid="preview-state"><span className="font-medium">Preview state: {PREVIEW_STATE_LABEL[r.state]}.</span> {r.description}{r.state === "ready" || r.state === "holder-lost" ? ` Expires ${fmt(new Date(r.expiresAt))}.` : ""}</p>;
}
export const PREVIEW_STATE_LABEL: Record<PublicPreview["state"], string> = { queued: "queued", building: "building", ready: "ready", "holder-lost": "worker stopped, being taken over", expired: "expired", failed: "failed", closed: "closed", unsupported: "not available" };

export function SiteCheck({ s, after }: { s: SiteVerification; after?: { checked?: boolean; clean?: boolean; reason?: string; regressionsRemaining?: Brief[] } }) {
  const elsewhere = s.regressionsElsewhere ?? [];
  const onChanged = s.regressionsOnChanged ?? [];
  return (
    <section aria-labelledby="site-check-h" className="space-y-2">
      <h3 id="site-check-h" className="font-medium">Other pages of the site</h3>
      <p className="break-words">{siteScopeSentence(s)}</p>
      {s.status === "checked" && <>
        <p>{elsewhere.length || onChanged.length ? `Found ${elsewhere.length + onChanged.length} new problem${elsewhere.length + onChanged.length === 1 ? "" : "s"} after the change.` : "No new problems at medium severity or above on the pages checked."}</p>
        {!!onChanged.length && <div><p className="font-medium">New problems on the changed pages</p>{briefList(onChanged)}</div>}
        {!!elsewhere.length && <div><p className="font-medium">New problems on other pages</p>{briefList(elsewhere)}</div>}
        {!!s.narrowed?.length && <div><p className="font-medium">Groups that only lost the changed page (not counted as new)</p>{briefList(s.narrowed)}</div>}
        {!!s.urls?.length && (
          <details>
            <summary className="cursor-pointer underline">Pages checked ({s.urls.length})</summary>
            <ul className="ml-4 mt-1 list-disc">{s.urls.map((u) => <li key={u.url}><span className="break-all">{u.url}</span> <span className="break-words text-muted">({u.reasons.map((x) => SCOPE_REASON_TEXT[x] ?? x).join(", ")})</span></li>)}</ul>
          </details>
        )}
      </>}
      {after && (after.checked
        ? <p>{after.clean ? "After rolling back, the same pages were checked again and the new problems are gone." : "After rolling back, the same pages were checked again and some problems remain; they may not come from this change:"}</p>
        : <p>After rolling back, the pages could not be checked again{after.reason ? `: ${after.reason}` : ""}.</p>)}
      {after?.checked && !after.clean && !!after.regressionsRemaining?.length && briefList(after.regressionsRemaining)}
    </section>
  );
}

