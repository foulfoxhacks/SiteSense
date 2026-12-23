"use client";
import { useActionState, useState } from "react";
import { addRuleAction, addWebsite, createApiKeyAction, type FormState } from "@/app/app/actions";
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
