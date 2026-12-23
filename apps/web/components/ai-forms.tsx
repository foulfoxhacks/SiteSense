"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import { ANTHROPIC_MODELS, DEFAULT_ANTHROPIC_MODEL, MAX_OUTPUT_TOKENS_LIMIT } from "@sitesense/integrations/anthropic-models";
import type { FormState } from "@/app/app/actions";
import { connectAnthropicAction, testPromptAction } from "@/app/app/settings/ai/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="break-words text-[13px] text-ok">{state.ok}</p>;
  return null;
}

const OTHER = "__other";
const EMPTY = { label: "", apiKey: "", model: DEFAULT_ANTHROPIC_MODEL, otherModel: "", inputPrice: "", outputPrice: "", maxOutputTokens: "4096", timeoutSeconds: "120" };

export function ConnectAnthropicForm() {
  const [state, run, pending] = useActionState<FormState, FormData>(connectAnthropicAction, undefined);
  // Controlled so a refused submission keeps what was typed (except nothing is echoed from the server).
  const [f, setF] = useState(EMPTY);
  const set = <K extends keyof typeof EMPTY>(k: K, v: string) => setF((cur) => ({ ...cur, [k]: v }));
  useEffect(() => { if (state?.ok) setF(EMPTY); }, [state]);
  const known = ANTHROPIC_MODELS.find((m) => m.id === f.model);
  return (
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => run(fd)); }} className="space-y-3">
      <div className="grid gap-3 md:grid-cols-2">
        <div><label htmlFor="ai-key" className={labelClass}>Anthropic API key</label><input id="ai-key" name="apiKey" type="password" required value={f.apiKey} onChange={(e) => set("apiKey", e.target.value)} autoComplete="off" className={inputClass} /></div>
        <div><label htmlFor="ai-label" className={labelClass}>Name (optional)</label><input id="ai-label" name="label" maxLength={120} value={f.label} onChange={(e) => set("label", e.target.value)} className={inputClass} /></div>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <label htmlFor="ai-model" className={labelClass}>Model</label>
          <select id="ai-model" value={f.model} onChange={(e) => set("model", e.target.value)} className={inputClass}>
            {ANTHROPIC_MODELS.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.id}), ${m.pricing.input} / ${m.pricing.output} per million tokens</option>)}
            <option value={OTHER}>Another model ID</option>
          </select>
          {known?.note && <p className="mt-1 text-[12px] text-muted">{known.note}</p>}
        </div>
        {f.model === OTHER
          ? <div><label htmlFor="ai-other" className={labelClass}>Model ID</label><input id="ai-other" value={f.otherModel} onChange={(e) => set("otherModel", e.target.value)} placeholder="claude-…" className={`${inputClass} font-mono`} /></div>
          : <div />}
      </div>
      <input type="hidden" name="model" value={f.model === OTHER ? f.otherModel : f.model} />
      <fieldset>
        <legend className={labelClass}>Prices in US dollars per million tokens (leave empty to use the list price above; required for another model ID)</legend>
        <div className="grid gap-3 md:grid-cols-2">
          <div><label htmlFor="ai-in" className={labelClass}>Input</label><input id="ai-in" name="inputPrice" inputMode="decimal" value={f.inputPrice} onChange={(e) => set("inputPrice", e.target.value)} className={inputClass} /></div>
          <div><label htmlFor="ai-out" className={labelClass}>Output</label><input id="ai-out" name="outputPrice" inputMode="decimal" value={f.outputPrice} onChange={(e) => set("outputPrice", e.target.value)} className={inputClass} /></div>
        </div>
      </fieldset>
      <div className="grid gap-3 md:grid-cols-2">
        <div><label htmlFor="ai-max" className={labelClass}>Most output tokens per call (1 to {MAX_OUTPUT_TOKENS_LIMIT.toLocaleString("en-US")})</label><input id="ai-max" name="maxOutputTokens" inputMode="numeric" value={f.maxOutputTokens} onChange={(e) => set("maxOutputTokens", e.target.value)} className={inputClass} /></div>
        <div><label htmlFor="ai-timeout" className={labelClass}>Timeout per attempt (10 to 600 seconds)</label><input id="ai-timeout" name="timeoutSeconds" inputMode="numeric" value={f.timeoutSeconds} onChange={(e) => set("timeoutSeconds", e.target.value)} className={inputClass} /></div>
      </div>
      <button className={buttonClass.primary} disabled={pending} type="submit">Save connection</button>
      <Feedback state={state} />
    </form>
  );
}

export function TestPromptForm() {
  const [state, run, pending] = useActionState<FormState, FormData>(testPromptAction, undefined);
  const [prompt, setPrompt] = useState("Reply with one short sentence confirming you can read this.");
  return (
    <form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); startTransition(() => run(fd)); }} className="space-y-3">
      <div><label htmlFor="ai-prompt" className={labelClass}>Prompt (at most 500 characters and 200 output tokens; it is checked against the budgets and logged like any call)</label>
        <textarea id="ai-prompt" name="prompt" rows={2} maxLength={500} value={prompt} onChange={(e) => setPrompt(e.target.value)} className={`${inputClass} h-auto py-1.5`} /></div>
      <button className={buttonClass.secondary} disabled={pending} type="submit">Send test prompt</button>
      <Feedback state={state} />
    </form>
  );
}
