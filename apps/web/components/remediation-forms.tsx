"use client";
import { startTransition, useActionState, useState } from "react";
import { HEADER_NAMES, PATCH_LABELS, REDIRECT_STATUSES, type PatchKind } from "@sitesense/adapters/ops";
import type { FormState } from "@/app/app/actions";
import {
  approveRemediationAction, cancelRemediationAction, previewRemediationAction, proposeRemediationAction, rejectRemediationAction, removeSiteConnectionAction, rollbackRemediationAction, saveSiteConnectionAction,
} from "@/app/app/remediation/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="break-words text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="break-words text-[13px] text-ok">{state.ok}</p>;
  return null;
}
const submitWith = (run: (fd: FormData) => void, extra?: Record<string, string>) => (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  for (const [k, v] of Object.entries(extra ?? {})) fd.set(k, v);
  startTransition(() => run(fd));
};

// ---- Site connection -----------------------------------------------------------------

export interface ConnectSite { id: string; label: string; connected: string | null }
export interface AdapterChoice { kind: string; label: string; location: "folder" | "remote" }

export function SiteConnectionForm({ sites, adapters, wordpress, roots }: { sites: ConnectSite[]; adapters: AdapterChoice[]; wordpress: Array<{ id: string; label: string }>; roots: string[] }) {
  const [state, run, pending] = useActionState<FormState, FormData>(saveSiteConnectionAction, undefined);
  const [f, setF] = useState({ websiteId: sites[0]?.id ?? "", kind: adapters[0]?.kind ?? "static", root: "", integrationId: wordpress[0]?.id ?? "", liveVerify: true });
  const a = adapters.find((x) => x.kind === f.kind);
  return (
    <form onSubmit={submitWith(run)} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div><label htmlFor="sc-site" className={labelClass}>Website</label>
          <select id="sc-site" name="websiteId" value={f.websiteId} onChange={(e) => setF({ ...f, websiteId: e.target.value })} className={inputClass}>
            {sites.map((s) => <option key={s.id} value={s.id}>{s.label}{s.connected ? ` (now: ${s.connected})` : ""}</option>)}
          </select></div>
        <div><label htmlFor="sc-kind" className={labelClass}>How the site is built</label>
          <select id="sc-kind" name="kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} className={inputClass}>
            {adapters.map((x) => <option key={x.kind} value={x.kind}>{x.label}</option>)}
          </select></div>
      </div>
      {a?.location === "folder" && (
        <div><label htmlFor="sc-root" className={labelClass}>Project folder on this server</label>
          <input id="sc-root" name="root" required value={f.root} onChange={(e) => setF({ ...f, root: e.target.value })} aria-describedby="sc-root-help" className={`${inputClass} font-mono`} />
          <p id="sc-root-help" className="mt-1 break-words text-[12px] text-muted">Must be a folder inside {roots.length === 1 ? <span className="font-mono">{roots[0]}</span> : roots.map((r, i) => <span key={r}>{i ? " or " : ""}<span className="font-mono">{r}</span></span>)} (set SITESENSE_ADAPTER_ROOTS to change). SiteSense writes only inside it.</p></div>
      )}
      {f.kind === "wordpress" && (wordpress.length ? (
        <div><label htmlFor="sc-wp" className={labelClass}>WordPress connection</label>
          <select id="sc-wp" name="integrationId" value={f.integrationId} onChange={(e) => setF({ ...f, integrationId: e.target.value })} className={inputClass}>
            {wordpress.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </select></div>
      ) : <p className="text-[13px]">Connect a WordPress site first on <a className="underline" href="/app/settings/integrations">Integrations</a> (site URL and an Application Password).</p>)}
      <label className="flex items-start gap-1.5 text-[13px]"><input type="checkbox" name="liveVerify" checked={f.liveVerify} onChange={(e) => setF({ ...f, liveVerify: e.target.checked })} className="mt-0.5 accent-[var(--accent)]" />
        <span>Verify on the live site: after writing, fetch and audit the changed pages at the website's URL, and roll back if they do not show the change. Turn off for projects that must be rebuilt and deployed first (Next.js).</span></label>
      <button className={buttonClass.primary} disabled={pending || !sites.length} type="submit">Save connection</button>
      <Feedback state={state} />
    </form>
  );
}

export function RemoveSiteConnection({ websiteId, label }: { websiteId: string; label: string }) {
  const [state, run, pending] = useActionState<FormState, FormData>(removeSiteConnectionAction, undefined);
  return (
    <form onSubmit={submitWith(run, { websiteId })} className="inline">
      <button className={buttonClass.ghost} disabled={pending} type="submit" aria-label={`Disconnect ${label}`}>Disconnect</button>
      <Feedback state={state} />
    </form>
  );
}

// ---- Proposing a change -------------------------------------------------------------

const FIELDS: Record<PatchKind, Array<{ name: string; label: string; type?: "textarea" | "url"; help?: string }>> = {
  "set-title": [{ name: "path", label: "Page path" }, { name: "value", label: "New title" }],
  "set-meta-description": [{ name: "path", label: "Page path" }, { name: "value", label: "New description", type: "textarea" }],
  "set-canonical": [{ name: "path", label: "Page path" }, { name: "href", label: "Canonical URL", type: "url" }],
  "set-robots-meta": [{ name: "path", label: "Page path" }, { name: "value", label: "Robots directives", help: "For example: index, follow" }],
  "add-json-ld": [{ name: "path", label: "Page path" }, { name: "data", label: "Structured data (JSON-LD)", type: "textarea", help: "A JSON object with @context and @type." }],
  "set-image-alt": [{ name: "path", label: "Page path" }, { name: "src", label: "Image address (as in the page)" }, { name: "alt", label: "Alt text" }],
  "replace-link": [{ name: "path", label: "Page path" }, { name: "from", label: "Link to replace (as in the page)" }, { name: "to", label: "New link" }],
  "set-robots-txt": [{ name: "content", label: "robots.txt", type: "textarea" }],
  "set-sitemap": [{ name: "urls", label: "Page URLs, one per line", type: "textarea" }],
  "set-redirect": [{ name: "from", label: "Old path", help: "For example: /old-page" }, { name: "to", label: "Redirect to (path or URL)", help: "For example: /new-page or https://example.com/page" }, { name: "status", label: "Status code", help: `One of ${REDIRECT_STATUSES.join(", ")}; 301 and 308 are permanent.` }],
  "set-header": [{ name: "source", label: "Path", help: "One path, or every path under a folder: /blog/*" }, { name: "name", label: "Header", help: `One of: ${HEADER_NAMES.join(", ")}.` }, { name: "value", label: "Value" }],
};

export interface ProposeSite { id: string; label: string; supports: PatchKind[] }

export function ProposeRemediationForm({ sites, initial, idPrefix = "p-new" }: { sites: ProposeSite[]; initial?: { websiteId: string; kind: PatchKind; values: Record<string, string>; finding?: string }; idPrefix?: string }) {
  const [state, run, pending] = useActionState<FormState, FormData>(proposeRemediationAction, undefined);
  const [websiteId, setSite] = useState(initial?.websiteId ?? sites[0]?.id ?? "");
  const site = sites.find((s) => s.id === websiteId) ?? sites[0];
  const [kind, setKind] = useState<PatchKind>(initial?.kind ?? site?.supports[0] ?? "set-title");
  const [values, setValues] = useState<Record<string, string>>(initial?.values ?? {});
  const idp = idPrefix;
  if (!site) return null;
  return (
    <form onSubmit={submitWith(run, { kind, ...(initial?.finding ? { finding: initial.finding } : {}) })} className="space-y-3">
      {!initial && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label htmlFor={`${idp}-site`} className={labelClass}>Website</label>
            <select id={`${idp}-site`} name="websiteId" value={websiteId} onChange={(e) => setSite(e.target.value)} className={inputClass}>
              {sites.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select></div>
          <div><label htmlFor={`${idp}-kind`} className={labelClass}>Change</label>
            <select id={`${idp}-kind`} value={kind} onChange={(e) => setKind(e.target.value as PatchKind)} className={inputClass}>
              {site.supports.map((k) => <option key={k} value={k}>{PATCH_LABELS[k]}</option>)}
            </select></div>
        </div>
      )}
      {initial && <input type="hidden" name="websiteId" value={websiteId} />}
      {FIELDS[kind].map((fd) => (
        <div key={fd.name}>
          <label htmlFor={`${idp}-${fd.name}`} className={labelClass}>{fd.label}</label>
          {fd.type === "textarea"
            ? <textarea id={`${idp}-${fd.name}`} name={fd.name} rows={fd.name === "value" ? 3 : 8} required value={values[fd.name] ?? ""} onChange={(e) => setValues({ ...values, [fd.name]: e.target.value })} aria-describedby={fd.help ? `${idp}-${fd.name}-help` : undefined} className={`${inputClass} h-auto py-1.5 ${fd.name === "value" ? "" : "font-mono"}`} />
            : <input id={`${idp}-${fd.name}`} name={fd.name} type={fd.type === "url" ? "url" : "text"} required value={values[fd.name] ?? ""} onChange={(e) => setValues({ ...values, [fd.name]: e.target.value })} aria-describedby={fd.help ? `${idp}-${fd.name}-help` : undefined} placeholder={fd.name === "path" ? "/about" : undefined} className={inputClass} />}
          {fd.help && <p id={`${idp}-${fd.name}-help`} className="mt-1 text-[12px] text-muted">{fd.help}</p>}
        </div>
      ))}
      <button className={buttonClass.primary} disabled={pending} type="submit">Plan this change</button>
      <p className="text-[12px] text-muted">Planning reads the site and shows the exact change. Nothing is written until an owner or admin approves it.</p>
      <Feedback state={state} />
    </form>
  );
}

// ---- Review -------------------------------------------------------------------------

export function ReviewRemediationForms({ id, fingerprint }: { id: string; fingerprint: string }) {
  const [aState, approve, aPending] = useActionState<FormState, FormData>(approveRemediationAction, undefined);
  const [rState, reject, rPending] = useActionState<FormState, FormData>(rejectRemediationAction, undefined);
  const [note, setNote] = useState("");
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <form onSubmit={submitWith(approve, { id, fingerprint })} className="space-y-3">
        <p className="text-[13px]">Approving applies exactly the change shown on this page (fingerprint <span className="font-mono">{fingerprint.slice(0, 12)}</span>). If it is changed in any way, the approval no longer counts.</p>
        <button className={buttonClass.primary} disabled={aPending} type="submit">Approve and apply</button>
        <Feedback state={aState} />
      </form>
      <form onSubmit={submitWith(reject, { id })} className="space-y-3">
        <div><label htmlFor="rem-reject-note" className={labelClass}>Note (optional)</label>
          <textarea id="rem-reject-note" name="note" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} className={`${inputClass} h-auto py-1.5`} /></div>
        <button className={buttonClass.danger} disabled={rPending} type="submit">Reject</button>
        <Feedback state={rState} />
      </form>
    </div>
  );
}

export function RemediationAction({ id, kind }: { id: string; kind: "cancel" | "rollback" | "preview" }) {
  const [state, run, pending] = useActionState<FormState, FormData>(kind === "cancel" ? cancelRemediationAction : kind === "preview" ? previewRemediationAction : rollbackRemediationAction, undefined);
  return (
    <form onSubmit={submitWith(run, { id })} className="space-y-2">
      <button className={kind === "rollback" ? buttonClass.danger : buttonClass.secondary} disabled={pending} type="submit">{kind === "cancel" ? "Cancel this change" : kind === "preview" ? "Preview on a copy" : "Roll back"}</button>
      <Feedback state={state} />
    </form>
  );
}
