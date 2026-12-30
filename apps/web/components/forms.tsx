"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import { addCompetitorAction, addRuleAction, updateRenderingAction, selectSearchConsolePropertyAction, addWebsite, createApiKeyAction, createEmailAction, createWebhookAction, type FormState } from "@/app/app/actions";
import { SMTP_MAX_RECIPIENTS, SMTP_SECURITY_CHOICES, WEBHOOK_EVENT_CHOICES } from "@/lib/webhook-events";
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
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="allowPrivate" checked={allowPrivate} onChange={(e) => setAllowPrivate(e.target.checked)} className="accent-[var(--accent)]" />Allow private network (for an endpoint on your own network; only if the server sets SITESENSE_ALLOW_PRIVATE_NETWORK=1; otherwise private and local addresses are refused)</label>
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

const EMPTY_EMAIL = { label: "", host: "", port: "", security: "starttls", username: "", password: "", from: "", recipients: "", allowPrivate: false, events: ["notification.*"] as string[] };

export function CreateEmailForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(createEmailAction, undefined);
  // Controlled so a refused submission keeps what was typed.
  const [f, setF] = useState(EMPTY_EMAIL);
  const set = <K extends keyof typeof EMPTY_EMAIL>(k: K, v: (typeof EMPTY_EMAIL)[K]) => setF((cur) => ({ ...cur, [k]: v }));
  useEffect(() => { if (state?.ok) setF(EMPTY_EMAIL); }, [state]);
  const defaultPort = f.security === "tls" ? "465" : f.security === "none" ? "25" : "587";
  return (
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => action(fd)); }} className="space-y-3">
      <div className="grid gap-3 md:grid-cols-[2fr_1fr_1.4fr]">
        <div><label htmlFor="em-host" className={labelClass}>SMTP server</label><input id="em-host" name="host" required value={f.host} onChange={(e) => set("host", e.target.value)} placeholder="smtp.example.com" autoComplete="off" className={inputClass} /></div>
        <div><label htmlFor="em-port" className={labelClass}>Port (optional)</label><input id="em-port" name="port" inputMode="numeric" value={f.port} onChange={(e) => set("port", e.target.value)} placeholder={defaultPort} className={inputClass} /></div>
        <div><label htmlFor="em-sec" className={labelClass}>Security</label>
          <select id="em-sec" name="security" value={f.security} onChange={(e) => set("security", e.target.value)} className={inputClass}>
            {SMTP_SECURITY_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </div>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div><label htmlFor="em-user" className={labelClass}>Username (optional)</label><input id="em-user" name="username" value={f.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" className={inputClass} /></div>
        <div><label htmlFor="em-pass" className={labelClass}>Password (optional)</label><input id="em-pass" name="password" type="password" value={f.password} onChange={(e) => set("password", e.target.value)} autoComplete="new-password" className={inputClass} /></div>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div><label htmlFor="em-from" className={labelClass}>From address</label><input id="em-from" name="from" type="email" required value={f.from} onChange={(e) => set("from", e.target.value)} placeholder="sitesense@example.com" className={inputClass} /></div>
        <div><label htmlFor="em-label" className={labelClass}>Name (optional)</label><input id="em-label" name="label" maxLength={120} value={f.label} onChange={(e) => set("label", e.target.value)} placeholder="Ops mailbox" className={inputClass} /></div>
      </div>
      <div>
        <label htmlFor="em-to" className={labelClass}>Recipients (up to {SMTP_MAX_RECIPIENTS}, separated by commas or new lines)</label>
        <textarea id="em-to" name="recipients" required rows={2} value={f.recipients} onChange={(e) => set("recipients", e.target.value)} placeholder="ops@example.com" className={`${inputClass} h-auto py-1.5`} />
      </div>
      <fieldset>
        <legend className={labelClass}>Send these events</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {WEBHOOK_EVENT_CHOICES.map((c) => (
            <label key={c.value} className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="events" value={c.value} checked={f.events.includes(c.value)} onChange={(e) => set("events", e.target.checked ? [...f.events, c.value] : f.events.filter((x) => x !== c.value))} className="accent-[var(--accent)]" />{c.label} <span className="font-mono text-[11.5px] text-muted">{c.value}</span></label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="allowPrivate" checked={f.allowPrivate} onChange={(e) => set("allowPrivate", e.target.checked)} className="accent-[var(--accent)]" />Allow private network (for a server on your own network; only if the server sets SITESENSE_ALLOW_PRIVATE_NETWORK=1; otherwise private and local addresses are refused)</label>
      <button className={buttonClass.primary} disabled={pending} type="submit">Add email connection</button>
      <Feedback state={state} />
    </form>
  );
}

export function AddCompetitorForm({ websites, canAllowPrivate, maxPages }: { websites: Array<{ id: string; url: string }>; canAllowPrivate: boolean; maxPages: number }) {
  const [state, action, pending] = useActionState<FormState, FormData>(addCompetitorAction, undefined);
  const empty = { websiteId: websites[0]?.id ?? "", url: "", label: "", maxPages: "100", allowPrivate: false };
  // Controlled so a refused submission keeps what was typed.
  const [f, setF] = useState(empty);
  const set = <K extends keyof typeof empty>(k: K, v: (typeof empty)[K]) => setF((cur) => ({ ...cur, [k]: v }));
  useEffect(() => { if (state?.ok) setF((cur) => ({ ...empty, websiteId: cur.websiteId })); }, [state]);
  return (
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => action(fd)); }} className="space-y-3">
      <div className="grid gap-3 md:grid-cols-[1.3fr_2fr]">
        <div><label htmlFor="cp-site" className={labelClass}>Compare with your website</label>
          <select id="cp-site" name="websiteId" value={f.websiteId} onChange={(e) => set("websiteId", e.target.value)} className={inputClass}>
            {websites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}
          </select>
        </div>
        <div><label htmlFor="cp-url" className={labelClass}>Competitor URL</label><input id="cp-url" name="url" required value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="https://competitor.example" className={inputClass} /></div>
      </div>
      <div className="grid gap-3 md:grid-cols-[2fr_1fr]">
        <div><label htmlFor="cp-label" className={labelClass}>Name (optional)</label><input id="cp-label" name="label" maxLength={120} value={f.label} onChange={(e) => set("label", e.target.value)} className={inputClass} /></div>
        <div><label htmlFor="cp-pages" className={labelClass}>Page budget per crawl</label><input id="cp-pages" name="maxPages" type="number" min={1} max={maxPages} value={f.maxPages} onChange={(e) => set("maxPages", e.target.value)} className={inputClass} /></div>
      </div>
      {canAllowPrivate && (
        <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="allowPrivate" checked={f.allowPrivate} onChange={(e) => set("allowPrivate", e.target.checked)} className="accent-[var(--accent)]" />Allow a private or local address (development only; needs SITESENSE_ALLOW_PRIVATE_NETWORK=1 on the server)</label>
      )}
      <button className={buttonClass.primary} disabled={pending} type="submit">{pending ? "Adding…" : "Add competitor"}</button>
      <Feedback state={state} />
    </form>
  );
}

export function SearchConsolePropertyForm({ connectionId, sites, websites, current }: { connectionId: string; sites: Array<{ siteUrl: string; permissionLevel: string; readable: boolean }>; websites: Array<{ id: string; url: string }>; current: { siteUrl: string | null; websiteId: string | null } }) {
  const [state, action, pending] = useActionState<FormState, FormData>(selectSearchConsolePropertyAction, undefined);
  const readable = sites.filter((x) => x.readable);
  // Controlled so a refused submission keeps the choices.
  const [f, setF] = useState({ siteUrl: current.siteUrl ?? readable[0]?.siteUrl ?? "", websiteId: current.websiteId ?? websites[0]?.id ?? "" });
  const id = connectionId.slice(0, 8);
  return (
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => action(fd)); }} className="space-y-3">
      <input type="hidden" name="connectionId" value={connectionId} />
      <div className="grid gap-3 md:grid-cols-2">
        <div><label htmlFor={`gsc-site-${id}`} className={labelClass}>Search Console property</label>
          <select id={`gsc-site-${id}`} name="siteUrl" value={f.siteUrl} onChange={(e) => setF((c) => ({ ...c, siteUrl: e.target.value }))} className={inputClass}>
            {sites.map((x) => <option key={x.siteUrl} value={x.siteUrl} disabled={!x.readable}>{x.siteUrl} ({x.permissionLevel}{x.readable ? "" : ", cannot read"})</option>)}
          </select>
        </div>
        <div><label htmlFor={`gsc-web-${id}`} className={labelClass}>Its data belongs to</label>
          <select id={`gsc-web-${id}`} name="websiteId" value={f.websiteId} onChange={(e) => setF((c) => ({ ...c, websiteId: e.target.value }))} className={inputClass}>
            {websites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}
          </select>
        </div>
      </div>
      <button className={buttonClass.primary} disabled={pending || !readable.length} type="submit">{pending ? "Saving…" : "Use this property"}</button>
      <Feedback state={state} />
    </form>
  );
}

export function RenderingForm({ websiteId, renderJs, renderMaxPages }: { websiteId: string; renderJs: boolean; renderMaxPages: number }) {
  const [state, action, pending] = useActionState<FormState, FormData>(updateRenderingAction, undefined);
  // Controlled so a refused submission keeps the choices.
  const [f, setF] = useState({ renderJs, renderMaxPages: String(renderMaxPages) });
  return (
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => action(fd)); }} className="space-y-3">
      <input type="hidden" name="websiteId" value={websiteId} />
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="renderJs" checked={f.renderJs} onChange={(e) => setF((c) => ({ ...c, renderJs: e.target.checked }))} className="accent-[var(--accent)]" />Render pages with JavaScript</label>
      <div className="max-w-[220px]"><label htmlFor={`rj-pages-${websiteId.slice(0, 8)}`} className={labelClass}>Pages to render per crawl</label>
        <input id={`rj-pages-${websiteId.slice(0, 8)}`} name="renderMaxPages" type="number" min={1} max={500} value={f.renderMaxPages} onChange={(e) => setF((c) => ({ ...c, renderMaxPages: e.target.value }))} className={inputClass} />
      </div>
      <button className={buttonClass.secondary} disabled={pending} type="submit">{pending ? "Saving…" : "Save rendering"}</button>
      <Feedback state={state} />
    </form>
  );
}
