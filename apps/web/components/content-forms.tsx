"use client";
import { startTransition, useActionState, useState } from "react";
import type { FormState } from "@/app/app/actions";
import { createDraftAction, editDraftAction, reviewDraftAction } from "@/app/app/content/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="text-[13px] text-ok">{state.ok}</p>;
  return null;
}

const submit = (run: (fd: FormData) => void) => (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const btn = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
  if (btn?.name) fd.set(btn.name, btn.value);
  startTransition(() => run(fd));
};

export function CreateDraftForm({ crawlId, pages, kinds, initial }: {
  crawlId: string;
  pages: Array<{ url: string; label: string }>;
  kinds: Array<{ value: string; label: string; description: string }>;
  initial: { url?: string; kind?: string; focus?: string };
}) {
  const [state, run, pending] = useActionState<FormState, FormData>(createDraftAction, undefined);
  const [f, setF] = useState({ url: initial.url && pages.some((p) => p.url === initial.url) ? initial.url : pages[0]?.url ?? "", kind: initial.kind ?? "meta", focus: initial.focus ?? "" });
  const kind = kinds.find((k) => k.value === f.kind);
  const needsFocus = f.kind === "rewrite" || f.kind === "answer";
  return (
    <form onSubmit={submit(run)} className="space-y-3">
      <input type="hidden" name="crawlId" value={crawlId} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div><label htmlFor="cf-url" className={labelClass}>Page</label>
          <select id="cf-url" name="url" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} className={inputClass}>
            {pages.map((p) => <option key={p.url} value={p.url}>{p.label}</option>)}
          </select></div>
        <div><label htmlFor="cf-kind" className={labelClass}>Draft</label>
          <select id="cf-kind" name="kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} aria-describedby="cf-kind-help" className={inputClass}>
            {kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
          <p id="cf-kind-help" className="mt-1 text-[12px] text-muted">{kind?.description}</p></div>
      </div>
      {needsFocus && (
        <div><label htmlFor="cf-focus" className={labelClass}>{f.kind === "answer" ? "Question heading to answer" : "Passage to rewrite"}</label>
          <textarea id="cf-focus" name="focus" rows={3} maxLength={2000} required value={f.focus} onChange={(e) => setF({ ...f, focus: e.target.value })} className={`${inputClass} h-auto py-1.5`} /></div>
      )}
      <p className="text-[12px] text-muted">The page's text, its outline and its open audit findings are sent to the AI provider. The call is checked against the AI budgets and logged. The result is saved as a draft for review.</p>
      <button className={buttonClass.primary} disabled={pending || !pages.length} type="submit">{pending ? "Generating…" : "Generate draft"}</button>
      <Feedback state={state} />
    </form>
  );
}

export function EditDraftForm({ id, body, locked }: { id: string; body: string; locked: boolean }) {
  const [state, run, pending] = useActionState<FormState, FormData>(editDraftAction, undefined);
  const [text, setText] = useState(body);
  return (
    <form onSubmit={submit(run)} className="space-y-3">
      <input type="hidden" name="id" value={id} />
      <div><label htmlFor="cf-body" className={labelClass}>Draft text (AI-generated; edit it before you use it)</label>
        <textarea id="cf-body" name="body" rows={12} value={text} readOnly={locked} onChange={(e) => setText(e.target.value)} className={`${inputClass} h-auto py-1.5 font-mono`} /></div>
      {!locked && <button className={buttonClass.secondary} disabled={pending || text === body} type="submit">Save edits</button>}
      <Feedback state={state} />
    </form>
  );
}

export function ReviewDraftForm({ id }: { id: string }) {
  const [state, run, pending] = useActionState<FormState, FormData>(reviewDraftAction, undefined);
  const [note, setNote] = useState("");
  return (
    <form onSubmit={submit(run)} className="space-y-3">
      <input type="hidden" name="id" value={id} />
      <div><label htmlFor="cf-note" className={labelClass}>Review note (optional)</label>
        <input id="cf-note" name="note" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} /></div>
      <div className="flex flex-wrap gap-2">
        <button className={buttonClass.primary} disabled={pending} type="submit" name="decision" value="approved">Approve draft</button>
        <button className={buttonClass.danger} disabled={pending} type="submit" name="decision" value="discarded">Discard draft</button>
      </div>
      <p className="text-[12px] text-muted">Approving records that you reviewed this text. SiteSense never publishes drafts or changes your website.</p>
      <Feedback state={state} />
    </form>
  );
}
