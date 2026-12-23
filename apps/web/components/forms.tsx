"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import { addRuleAction, addWebsite, createApiKeyAction, createWebhookAction, type FormState } from "@/app/app/actions";
import { WEBHOOK_EVENT_CHOICES } from "@/lib/webhook-events";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="text-[13px] text-ok">{state.ok}</p>;
  return null;
}

export function AddWebsiteForm({ canAllowPrivate }: { canAllowPrivate: boolean }) {
  const [state, action, pending] = useActionState<FormState, FormData>(addWebsite, undefined);
  return (
    <form action={action} className="grid gap-3 md:grid-cols-[2fr_1fr_1fr_auto] md:items-end">
      <div>
        <label htmlFor="url" className={labelClass}>Website URL</label>
        <input id="url" name="url" required placeholder="https://example.com" className={inputClass} />
      </div>
      <div>
        <label htmlFor="maxPages" className={labelClass}>Page budget per crawl</label>
        <input id="maxPages" name="maxPages" type="number" min={1} max={100000} defaultValue={500} className={inputClass} />
      </div>
      <div>
        <label htmlFor="recrawl" className={labelClass}>Recrawl automatically</label>
        <select id="recrawl" name="recrawl" className={inputClass} defaultValue="">
          <option value="">Never</option><option value="24">Daily</option><option value="168">Weekly</option>
        </select>
      </div>
      <button className={buttonClass.primary} disabled={pending} type="submit">{pending ? "Connecting…" : "Connect website"}</button>
      {canAllowPrivate && (
        <label className="flex items-center gap-2 text-[12px] text-muted md:col-span-4">
          <input type="checkbox" name="allowPrivate" className="accent-[var(--accent)]" />
          Allow crawling a private or local address (development only; disables the SSRF guard for this site)
        </label>
      )}
      <div className="md:col-span-4"><Feedback state={state} /></div>
    </form>
  );
}

export function AddRuleForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(addRuleAction, undefined);
  return (
    <form action={action} className="grid gap-3 md:grid-cols-[1.5fr_1fr_1fr_2fr_auto] md:items-end">
      <div><label htmlFor="actionType" className={labelClass}>Action type (glob)</label><input id="actionType" name="actionType" required placeholder="crawl.*" className={`${inputClass} font-mono`} /></div>
      <div><label htmlFor="effect" className={labelClass}>Effect</label>
        <select id="effect" name="effect" className={inputClass}><option value="allow">Allow</option><option value="require_approval">Require approval</option><option value="deny">Deny</option></select></div>
      <div><label htmlFor="maxRisk" className={labelClass}>Highest risk allowed</label>
        <select id="maxRisk" name="maxRisk" defaultValue="low" className={inputClass}>{["none", "low", "medium", "high", "critical"].map((r) => <option key={r}>{r}</option>)}</select></div>
      <div><label htmlFor="description" className={labelClass}>Why (optional)</label><input id="description" name="description" className={inputClass} /></div>
      <button className={buttonClass.primary} disabled={pending} type="submit">Add rule</button>
      <div className="md:col-span-5"><Feedback state={state} /></div>
    </form>
  );
}

export function CreateApiKeyForm({ scopes }: { scopes: string[] }) {
  const [state, action, pending] = useActionState<FormState, FormData>(createApiKeyAction, undefined);
  const [copied, setCopied] = useState(false);
  return (
    <form action={action} className="space-y-3">
      <div className="max-w-sm"><label htmlFor="name" className={labelClass}>Key name</label><input id="name" name="name" required placeholder="CI pipeline" className={inputClass} /></div>
      <fieldset>
        <legend className={labelClass}>Scopes (limited to what your role can do)</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {scopes.map((sc) => (
            <label key={sc} className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="scopes" value={sc} defaultChecked={sc === "project.read" || sc === "audit.read"} className="accent-[var(--accent)]" /><span className="font-mono text-[12px]">{sc}</span></label>
          ))}
        </div>
      </fieldset>
      <button className={buttonClass.primary} disabled={pending} type="submit">Create key</button>
      <Feedback state={state} />
      {state?.secret && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-accent/50 bg-accent/10 p-3">
          <code className="break-all font-mono text-[12.5px]">{state.secret}</code>
          <button type="button" className={buttonClass.secondary} onClick={() => { void navigator.clipboard.writeText(state.secret!); setCopied(true); }}>{copied ? "Copied" : "Copy"}</button>
        </div>
      )}
    </form>
  );
}

export function CreateWebhookForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(createWebhookAction, undefined);
  const [copied, setCopied] = useState(false);
  // Controlled so a refused submission keeps what was typed (React resets uncontrolled fields after an action).
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [allowPrivate, setAllowPrivate] = useState(false);
  const [events, setEvents] = useState<string[]>(["notification.*"]);
  // Clear the fields once a webhook was added; keep them when the server refused the input.
  useEffect(() => {
    if (state?.secret) { setUrl(""); setDescription(""); setAllowPrivate(false); setEvents(["notification.*"]); setCopied(false); }
  }, [state]);
  return (
    // Submitted by hand so React does not reset the form DOM under these controlled inputs.
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => action(fd)); }} className="space-y-3">
      <div className="grid gap-3 md:grid-cols-[2fr_1fr]">
        <div><label htmlFor="wh-url" className={labelClass}>Endpoint URL</label><input id="wh-url" name="url" type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.example.com/sitesense" className={inputClass} /></div>
        <div><label htmlFor="wh-desc" className={labelClass}>Description (optional)</label><input id="wh-desc" name="description" maxLength={120} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Ops channel relay" className={inputClass} /></div>
      </div>
      <fieldset>
        <legend className={labelClass}>Send these events</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {WEBHOOK_EVENT_CHOICES.map((c) => (
            <label key={c.value} className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="events" value={c.value} checked={events.includes(c.value)} onChange={(e) => setEvents((cur) => e.target.checked ? [...cur, c.value] : cur.filter((x) => x !== c.value))} className="accent-[var(--accent)]" />{c.label} <span className="font-mono text-[11.5px] text-muted">{c.value}</span></label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="allowPrivate" checked={allowPrivate} onChange={(e) => setAllowPrivate(e.target.checked)} className="accent-[var(--accent)]" />Allow private network (for an endpoint on your own network; otherwise private and local addresses are refused)</label>
      <button className={buttonClass.primary} disabled={pending} type="submit">Add webhook</button>
      <Feedback state={state} />
      {state?.secret && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-accent/50 bg-accent/10 p-3">
          <span className="text-[12px] text-muted">Signing secret</span>
          <code className="break-all font-mono text-[12.5px]">{state.secret}</code>
          <button type="button" className={buttonClass.secondary} onClick={() => { void navigator.clipboard.writeText(state.secret!); setCopied(true); }}>{copied ? "Copied" : "Copy"}</button>
        </div>
      )}
    </form>
  );
}
