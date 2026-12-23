"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import type { FormState } from "@/app/app/actions";
import {
  addExperimentAction, addFunnelAction, addGoalAction, experimentStatusAction, purgeTrackingAction, updateTrackingAction,
} from "@/app/app/conversions/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="text-[13px] text-ok">{state.ok}</p>;
  return null;
}

/** Controlled form state that survives a refused submit and resets after a successful one. */
function useKept<T extends Record<string, unknown>>(action: (s: FormState, fd: FormData) => Promise<FormState>, empty: T, resetOnOk = true) {
  const [state, run, pending] = useActionState<FormState, FormData>(action, undefined);
  const [f, setF] = useState(empty);
  useEffect(() => { if (state?.ok && resetOnOk) setF(empty); }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = <K extends keyof T>(k: K, v: T[K]) => setF((cur) => ({ ...cur, [k]: v }));
  // Submitted by hand so React does not reset the form DOM under the controlled inputs.
  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => run(fd)); };
  return { state, pending, f, set, onSubmit };
}

const IDENTITY_CHOICES = [
  { value: "none", label: "None: store nothing on the visitor's device (default)" },
  { value: "session", label: "Session: a random id in sessionStorage, gone when the tab closes" },
  { value: "local", label: "Local: a random id in localStorage, renewed every 30 days" },
];

export function TrackingSettingsForm(p: { siteId: string; enabled: boolean; identity: string; origins: string[]; retentionDays: number }) {
  const k = useKept(updateTrackingAction, { enabled: p.enabled, identity: p.identity, origins: p.origins.join("\n"), retentionDays: String(p.retentionDays) }, false);
  return (
    <form onSubmit={k.onSubmit} className="space-y-3">
      <input type="hidden" name="siteId" value={p.siteId} />
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="enabled" checked={k.f.enabled} onChange={(e) => k.set("enabled", e.target.checked)} className="accent-[var(--accent)]" />Accept events for this website</label>
      <div>
        <label htmlFor="cv-identity" className={labelClass}>Visitor identification</label>
        <select id="cv-identity" name="identity" value={k.f.identity} onChange={(e) => k.set("identity", e.target.value)} className={inputClass}>
          {IDENTITY_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
        <p className="mt-1 text-[12px] text-muted">Funnels, visitor counts and experiments need session or local. Storing an id on a visitor&apos;s device may need their consent where you operate (for example under the ePrivacy Directive); check before you switch it on.</p>
      </div>
      <div className="grid gap-3 md:grid-cols-[2fr_1fr]">
        <div>
          <label htmlFor="cv-origins" className={labelClass}>Origins allowed to send events (one per line)</label>
          <textarea id="cv-origins" name="origins" rows={2} value={k.f.origins} onChange={(e) => k.set("origins", e.target.value)} className={`${inputClass} h-auto py-1.5 font-mono`} />
        </div>
        <div>
          <label htmlFor="cv-retention" className={labelClass}>Keep events for (days)</label>
          <input id="cv-retention" name="retentionDays" inputMode="numeric" value={k.f.retentionDays} onChange={(e) => k.set("retentionDays", e.target.value)} className={inputClass} />
        </div>
      </div>
      <button className={buttonClass.primary} disabled={k.pending} type="submit">Save settings</button>
      <Feedback state={k.state} />
    </form>
  );
}

export function PurgeTrackingForm({ siteId }: { siteId: string }) {
  const k = useKept(purgeTrackingAction, { confirm: false });
  return (
    <form onSubmit={k.onSubmit} className="space-y-2">
      <input type="hidden" name="siteId" value={siteId} />
      <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="confirm" checked={k.f.confirm} onChange={(e) => k.set("confirm", e.target.checked)} className="accent-[var(--accent)]" />I understand that every collected event and exposure of this website is deleted and cannot be restored</label>
      <button className={buttonClass.danger} disabled={k.pending} type="submit">Delete collected data</button>
      <Feedback state={k.state} />
    </form>
  );
}

export function AddGoalForm({ siteId }: { siteId: string }) {
  const k = useKept(addGoalAction, { name: "", kind: "path", match: "" });
  return (
    <form onSubmit={k.onSubmit} className="grid gap-3 md:grid-cols-[1.2fr_1fr_1.5fr_auto] md:items-end">
      <input type="hidden" name="siteId" value={siteId} />
      <div><label htmlFor="goal-name" className={labelClass}>Goal name</label><input id="goal-name" name="name" required maxLength={80} value={k.f.name} onChange={(e) => k.set("name", e.target.value)} placeholder="Sign-up" className={inputClass} /></div>
      <div><label htmlFor="goal-kind" className={labelClass}>Reached when the visitor</label>
        <select id="goal-kind" name="kind" value={k.f.kind} onChange={(e) => k.set("kind", e.target.value)} className={inputClass}><option value="path">views a page</option><option value="event">sends an event</option></select></div>
      <div><label htmlFor="goal-match" className={labelClass}>{k.f.kind === "path" ? "Page path (end with * for a prefix)" : "Event name"}</label><input id="goal-match" name="match" required value={k.f.match} onChange={(e) => k.set("match", e.target.value)} placeholder={k.f.kind === "path" ? "/thanks" : "signup"} className={`${inputClass} font-mono`} /></div>
      <button className={buttonClass.primary} disabled={k.pending} type="submit">Add goal</button>
      <div className="md:col-span-4"><Feedback state={k.state} /></div>
    </form>
  );
}

const EMPTY_STEPS = [{ kind: "path", match: "" }, { kind: "path", match: "" }, { kind: "path", match: "" }];

export function AddFunnelForm({ siteId }: { siteId: string }) {
  const k = useKept(addFunnelAction, { name: "", steps: EMPTY_STEPS });
  const setStep = (i: number, patch: Partial<{ kind: string; match: string }>) => k.set("steps", k.f.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <form onSubmit={k.onSubmit} className="space-y-3">
      <input type="hidden" name="siteId" value={siteId} />
      <div className="max-w-sm"><label htmlFor="fn-name" className={labelClass}>Funnel name</label><input id="fn-name" name="name" required maxLength={80} value={k.f.name} onChange={(e) => k.set("name", e.target.value)} placeholder="Checkout" className={inputClass} /></div>
      <fieldset className="space-y-2">
        <legend className={labelClass}>Steps in order (2 to 6; empty steps are ignored)</legend>
        {k.f.steps.map((s, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[auto_9rem_1fr] sm:items-center">
            <span className="text-[12px] text-muted">Step {i + 1}</span>
            <select aria-label={`Step ${i + 1} type`} name="stepKind" value={s.kind} onChange={(e) => setStep(i, { kind: e.target.value })} className={inputClass}><option value="path">Page</option><option value="event">Event</option></select>
            <input aria-label={`Step ${i + 1} ${s.kind === "path" ? "page path" : "event name"}`} name="stepMatch" value={s.match} onChange={(e) => setStep(i, { match: e.target.value })} placeholder={s.kind === "path" ? "/pricing" : "checkout"} className={`${inputClass} font-mono`} />
          </div>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        {k.f.steps.length < 6 && <button type="button" className={buttonClass.secondary} onClick={() => k.set("steps", [...k.f.steps, { kind: "path", match: "" }])}>Add a step</button>}
        <button className={buttonClass.primary} disabled={k.pending} type="submit">Add funnel</button>
      </div>
      <Feedback state={k.state} />
    </form>
  );
}

export function AddExperimentForm({ siteId, goals }: { siteId: string; goals: Array<{ id: string; name: string }> }) {
  const k = useKept(addExperimentAction, { name: "", key: "", variantA: "control", variantB: "", goalId: goals[0]?.id ?? "" });
  return (
    <form onSubmit={k.onSubmit} className="space-y-3">
      <input type="hidden" name="siteId" value={siteId} />
      <div className="grid gap-3 md:grid-cols-2">
        <div><label htmlFor="ex-name" className={labelClass}>Name</label><input id="ex-name" name="name" maxLength={80} value={k.f.name} onChange={(e) => k.set("name", e.target.value)} placeholder="New hero headline" className={inputClass} /></div>
        <div><label htmlFor="ex-key" className={labelClass}>Key (used in your page&apos;s code)</label><input id="ex-key" name="key" required value={k.f.key} onChange={(e) => k.set("key", e.target.value)} placeholder="hero-headline" className={`${inputClass} font-mono`} /></div>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <div><label htmlFor="ex-a" className={labelClass}>Variant A (the current version)</label><input id="ex-a" name="variantA" required value={k.f.variantA} onChange={(e) => k.set("variantA", e.target.value)} className={`${inputClass} font-mono`} /></div>
        <div><label htmlFor="ex-b" className={labelClass}>Variant B (the change)</label><input id="ex-b" name="variantB" required value={k.f.variantB} onChange={(e) => k.set("variantB", e.target.value)} placeholder="bold" className={`${inputClass} font-mono`} /></div>
        <div><label htmlFor="ex-goal" className={labelClass}>Measured by goal</label>
          <select id="ex-goal" name="goalId" value={k.f.goalId} onChange={(e) => k.set("goalId", e.target.value)} className={inputClass}>
            {goals.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select></div>
      </div>
      <button className={buttonClass.primary} disabled={k.pending || !goals.length} type="submit">Save as draft</button>
      <Feedback state={k.state} />
    </form>
  );
}

export function ExperimentStatusForm({ experimentId, to }: { experimentId: string; to: "running" | "stopped" }) {
  const [state, run, pending] = useActionState<FormState, FormData>(experimentStatusAction, undefined);
  return (
    <form action={run} className="inline-flex flex-col items-end gap-1">
      <input type="hidden" name="experimentId" value={experimentId} />
      <input type="hidden" name="to" value={to} />
      <button className={to === "running" ? buttonClass.primary : buttonClass.secondary} disabled={pending} type="submit">{to === "running" ? "Start" : "Stop"}</button>
      {state?.error && <p role="alert" className="max-w-[40ch] text-right text-[12px] text-critical">{state.error}</p>}
    </form>
  );
}
