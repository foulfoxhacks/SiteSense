"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import { MASTODON_VISIBILITIES, MASTODON_VISIBILITY_LABELS, mastodonLength } from "@sitesense/integrations/mastodon-text";
import type { FormState } from "@/app/app/actions";
import { approvePostAction, cancelPostAction, connectMastodonAction, createPostAction, editPostAction, rejectPostAction, submitPostAction } from "@/app/app/publish/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="text-[13px] text-ok">{state.ok}</p>;
  return null;
}
const submitWith = (run: (fd: FormData) => void, extra?: Record<string, string>) => (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
  if (submitter?.name) fd.set(submitter.name, submitter.value);
  for (const [k, v] of Object.entries(extra ?? {})) fd.set(k, v);
  startTransition(() => run(fd));
};

export interface ComposeConnection { id: string; label: string; maxCharacters: number; charactersPerUrl: number }

function PostFields({ f, set, limit, perUrl, idp }: { f: { text: string; visibility: string; language: string }; set: (k: "text" | "visibility" | "language", v: string) => void; limit: number; perUrl: number; idp: string }) {
  const n = mastodonLength(f.text.trim(), perUrl);
  const over = n > limit;
  return (
    <>
      <div>
        <label htmlFor={`${idp}-text`} className={labelClass}>Post</label>
        <textarea id={`${idp}-text`} name="text" rows={6} required value={f.text} onChange={(e) => set("text", e.target.value)} aria-describedby={`${idp}-count`} className={`${inputClass} h-auto py-1.5`} />
        <p id={`${idp}-count`} className={`text-[12px] ${over ? "text-critical" : "text-muted"}`} aria-live="polite">{n} of {limit} characters{over ? `: ${n - limit} too many` : ""} (each link counts as {perUrl})</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div><label htmlFor={`${idp}-vis`} className={labelClass}>Who can see it</label>
          <select id={`${idp}-vis`} name="visibility" value={f.visibility} onChange={(e) => set("visibility", e.target.value)} className={inputClass}>
            {MASTODON_VISIBILITIES.map((v) => <option key={v} value={v}>{MASTODON_VISIBILITY_LABELS[v]}</option>)}
          </select></div>
        <div><label htmlFor={`${idp}-lang`} className={labelClass}>Language (optional, two letters)</label>
          <input id={`${idp}-lang`} name="language" maxLength={2} value={f.language} onChange={(e) => set("language", e.target.value.toLowerCase())} className={inputClass} placeholder="en" /></div>
      </div>
    </>
  );
}

export function ComposePostForm({ connections }: { connections: ComposeConnection[] }) {
  const [state, run, pending] = useActionState<FormState, FormData>(createPostAction, undefined);
  const [f, setF] = useState({ integrationId: connections[0]?.id ?? "", text: "", visibility: "public", language: "" });
  const c = connections.find((x) => x.id === f.integrationId) ?? connections[0]!;
  return (
    <form onSubmit={submitWith(run)} className="space-y-3">
      <div><label htmlFor="post-conn" className={labelClass}>Account</label>
        <select id="post-conn" name="integrationId" value={f.integrationId} onChange={(e) => setF({ ...f, integrationId: e.target.value })} className={inputClass}>
          {connections.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </select></div>
      <PostFields f={f} set={(k, v) => setF({ ...f, [k]: v })} limit={c.maxCharacters} perUrl={c.charactersPerUrl} idp="new" />
      <div className="flex flex-wrap gap-2">
        <button className={buttonClass.primary} disabled={pending} type="submit" name="submit" value="1">Save and send for review</button>
        <button className={buttonClass.secondary} disabled={pending} type="submit" name="submit" value="0">Save as draft</button>
      </div>
      <Feedback state={state} />
    </form>
  );
}

export function EditPostForm({ post, limit, perUrl }: { post: { id: string; text: string; visibility: string; language: string | null; status: string }; limit: number; perUrl: number }) {
  const [state, run, pending] = useActionState<FormState, FormData>(editPostAction, undefined);
  const [f, setF] = useState({ text: post.text, visibility: post.visibility, language: post.language ?? "" });
  return (
    <form onSubmit={submitWith(run, { id: post.id, status: post.status })} className="space-y-3">
      <PostFields f={f} set={(k, v) => setF({ ...f, [k]: v })} limit={limit} perUrl={perUrl} idp="edit" />
      {post.status !== "draft" && <p className="text-[12px] text-muted">Saving a change makes the post a draft again; it then needs a new review.</p>}
      <button className={buttonClass.secondary} disabled={pending} type="submit">Save changes</button>
      <Feedback state={state} />
    </form>
  );
}

export function SimplePostAction({ id, kind }: { id: string; kind: "submit" | "cancel" }) {
  const [state, run, pending] = useActionState<FormState, FormData>(kind === "submit" ? submitPostAction : cancelPostAction, undefined);
  return (
    <form onSubmit={submitWith(run, { id })} className="space-y-2">
      <button className={kind === "submit" ? buttonClass.primary : buttonClass.danger} disabled={pending} type="submit">{kind === "submit" ? "Send for review" : "Cancel post"}</button>
      <Feedback state={state} />
    </form>
  );
}

function localInput(d: Date) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function ReviewPostForms({ id, contentHash }: { id: string; contentHash: string }) {
  const [aState, approve, aPending] = useActionState<FormState, FormData>(approvePostAction, undefined);
  const [rState, reject, rPending] = useActionState<FormState, FormData>(rejectPostAction, undefined);
  const [when, setWhen] = useState<"now" | "later">("now");
  const [at, setAt] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => { setAt(localInput(new Date(Date.now() + 3_600_000))); }, []);
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <form onSubmit={(e) => submitWith(approve, { id, contentHash, tzOffset: String(new Date().getTimezoneOffset()) })(e)} className="space-y-3">
        <fieldset className="space-y-1">
          <legend className={labelClass}>Publish</legend>
          <label className="flex items-center gap-1.5 text-[13px]"><input type="radio" name="when" value="now" checked={when === "now"} onChange={() => setWhen("now")} className="accent-[var(--accent)]" />Now</label>
          <label className="flex items-center gap-1.5 text-[13px]"><input type="radio" name="when" value="later" checked={when === "later"} onChange={() => setWhen("later")} className="accent-[var(--accent)]" />At a time</label>
        </fieldset>
        {when === "later" && <div><label htmlFor="publish-at" className={labelClass}>Date and time (your time zone)</label>
          <input id="publish-at" name="publishAt" type="datetime-local" required value={at} onChange={(e) => setAt(e.target.value)} className={inputClass} /></div>}
        <p className="text-[12px] text-muted">You approve exactly the text shown above. If it changes before you approve, the approval is refused.</p>
        <button className={buttonClass.primary} disabled={aPending} type="submit">Approve and schedule</button>
        <Feedback state={aState} />
      </form>
      <form onSubmit={submitWith(reject, { id })} className="space-y-3">
        <div><label htmlFor="reject-note" className={labelClass}>Note for the author</label>
          <textarea id="reject-note" name="note" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} className={`${inputClass} h-auto py-1.5`} /></div>
        <button className={buttonClass.danger} disabled={rPending} type="submit">Reject</button>
        <Feedback state={rState} />
      </form>
    </div>
  );
}

export function ConnectMastodonForm() {
  const [state, run, pending] = useActionState<FormState, FormData>(connectMastodonAction, undefined);
  const empty = { label: "", instance: "", token: "", allowPrivate: false };
  const [f, setF] = useState(empty);
  useEffect(() => { if (state?.ok) setF(empty); }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <form onSubmit={submitWith(run)} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <div><label htmlFor="md-label" className={labelClass}>Name (optional)</label>
          <input id="md-label" name="label" maxLength={120} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} className={inputClass} /></div>
        <div><label htmlFor="md-instance" className={labelClass}>Instance</label>
          <input id="md-instance" name="instance" required value={f.instance} onChange={(e) => setF({ ...f, instance: e.target.value })} className={inputClass} placeholder="mastodon.social" /></div>
        <div><label htmlFor="md-token" className={labelClass}>Access token</label>
          <input id="md-token" name="token" type="password" autoComplete="off" required value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} aria-describedby="md-help" className={inputClass} /></div>
      </div>
      <p id="md-help" className="text-[12px] text-muted">On your instance: Preferences, Development, New application, with scopes write:statuses and read:accounts. Copy "Your access token".</p>
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="allowPrivate" checked={f.allowPrivate} onChange={(e) => setF({ ...f, allowPrivate: e.target.checked })} className="accent-[var(--accent)]" />The instance is on my own network (allows private addresses and http; needs SITESENSE_ALLOW_PRIVATE_NETWORK=1 on the server)</label>
      <button className={buttonClass.primary} disabled={pending} type="submit">Save Mastodon connection</button>
      <Feedback state={state} />
    </form>
  );
}
