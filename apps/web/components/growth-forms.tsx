"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import { WEBHOOK_EVENT_CHOICES } from "@sitesense/integrations/webhook-events";
import type { FormState } from "@/app/app/actions";
import { connectChatAction } from "@/app/app/settings/chat/actions";
import { connectGithubAction } from "@/app/app/developer/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Feedback({ state }: { state: FormState }) {
  if (state?.error) return <p role="alert" className="text-[13px] text-critical">{state.error}</p>;
  if (state?.ok) return <p role="status" className="text-[13px] text-ok">{state.ok}</p>;
  return null;
}
const submit = (run: (fd: FormData) => void) => (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  startTransition(() => run(fd));
};

export function ConnectChatForm({ provider }: { provider: "discord" | "telegram" }) {
  const [state, run, pending] = useActionState<FormState, FormData>(connectChatAction, undefined);
  const empty = { label: "", secret: "", chatId: "", events: ["notification.*"] as string[] };
  const [f, setF] = useState(empty);
  useEffect(() => { if (state?.ok) setF(empty); }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  const id = (k: string) => `${provider}-${k}`;
  const toggle = (v: string) => setF((cur) => ({ ...cur, events: cur.events.includes(v) ? cur.events.filter((x) => x !== v) : [...cur.events, v] }));
  return (
    <form onSubmit={submit(run)} className="space-y-3">
      <input type="hidden" name="provider" value={provider} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div><label htmlFor={id("label")} className={labelClass}>Name (optional)</label>
          <input id={id("label")} name="label" maxLength={120} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} className={inputClass} /></div>
        {provider === "discord" ? (
          <div><label htmlFor={id("secret")} className={labelClass}>Webhook URL</label>
            <input id={id("secret")} name="webhookUrl" type="password" autoComplete="off" required value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} aria-describedby={id("help")} className={inputClass} placeholder="https://discord.com/api/webhooks/…" /></div>
        ) : (
          <div><label htmlFor={id("secret")} className={labelClass}>Bot token</label>
            <input id={id("secret")} name="botToken" type="password" autoComplete="off" required value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} aria-describedby={id("help")} className={inputClass} placeholder="123456789:ABC…" /></div>
        )}
        {provider === "telegram" && (
          <div><label htmlFor={id("chat")} className={labelClass}>Chat ID or @channel</label>
            <input id={id("chat")} name="chatId" required value={f.chatId} onChange={(e) => setF({ ...f, chatId: e.target.value })} className={inputClass} placeholder="-1001234567890" /></div>
        )}
      </div>
      <p id={id("help")} className="text-[12px] text-muted">{provider === "discord"
        ? "In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL. The URL contains the webhook's secret."
        : "In Telegram: create a bot with @BotFather, add it to the chat or channel (as an admin for channels), and enter the chat's ID or @username."}</p>
      <fieldset>
        <legend className={labelClass}>Post these notifications</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {WEBHOOK_EVENT_CHOICES.map((c) => (
            <label key={c.value} className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" name="events" value={c.value} checked={f.events.includes(c.value)} onChange={() => toggle(c.value)} className="accent-[var(--accent)]" />{c.label}</label>
          ))}
        </div>
      </fieldset>
      <button className={buttonClass.primary} disabled={pending} type="submit">Save {provider === "discord" ? "Discord" : "Telegram"} connection</button>
      <Feedback state={state} />
    </form>
  );
}

export function ConnectGithubForm() {
  const [state, run, pending] = useActionState<FormState, FormData>(connectGithubAction, undefined);
  const empty = { label: "", token: "", repos: "" };
  const [f, setF] = useState(empty);
  useEffect(() => { if (state?.ok) setF(empty); }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <form onSubmit={submit(run)} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div><label htmlFor="gh-label" className={labelClass}>Name (optional)</label>
          <input id="gh-label" name="label" maxLength={120} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} className={inputClass} /></div>
        <div><label htmlFor="gh-token" className={labelClass}>Token</label>
          <input id="gh-token" name="token" type="password" autoComplete="off" required value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} aria-describedby="gh-token-help" className={inputClass} placeholder="github_pat_…" /></div>
      </div>
      <p id="gh-token-help" className="text-[12px] text-muted">Create a fine-grained personal access token on GitHub (Settings, Developer settings) for these repositories with read-only Metadata and Issues access. SiteSense only reads.</p>
      <div><label htmlFor="gh-repos" className={labelClass}>Repositories (owner/name, one per line, at most 10)</label>
        <textarea id="gh-repos" name="repos" rows={3} required value={f.repos} onChange={(e) => setF({ ...f, repos: e.target.value })} className={`${inputClass} h-auto py-1.5 font-mono`} placeholder="acme/widgets" /></div>
      <button className={buttonClass.primary} disabled={pending} type="submit">Save GitHub connection</button>
      <Feedback state={state} />
    </form>
  );
}
