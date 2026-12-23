import Link from "next/link";
import * as repo from "@sitesense/database";
import { ANTHROPIC_MODELS, ANTHROPIC_PRICES_CHECKED, ANTHROPIC_PRICES_SOURCE, anthropicEndpoints, anthropicSettings } from "@sitesense/integrations";
import { formatUsd } from "@sitesense/ai";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { ConnectAnthropicForm, TestPromptForm } from "@/components/ai-forms";
import { buttonClass, Denied, PageHeader, Panel, Stat, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction } from "../../actions";
import { removeAnthropicAction, toggleAnthropicAction } from "./actions";

export const metadata = { title: "AI" };
export const dynamic = "force-dynamic";

const OUTCOME_TEXT: Record<string, string> = {
  ok: "answered", refused: "declined by the model", budget: "refused: budget", "not-connected": "not connected", "rate-limited": "rate-limited or busy", timeout: "no answer", error: "error",
};

export default async function AiPage() {
  const s = await requireSession();
  if (!s.can("integration.manage")) return (<><PageHeader title="AI" /><Denied permission="integration.manage" /></>);
  const d = await db();
  const since = new Date(Date.now() - 30 * 86_400_000);
  const [all, health, budgets, recent, usage] = await Promise.all([
    repo.listIntegrations(d, s.workspace.id, "anthropic"),
    repo.listIntegrationHealth(d, s.workspace.id, "anthropic"),
    repo.budgetsFor(d, s.workspace.id),
    repo.listAiCalls(d, s.workspace.id, 30),
    repo.aiUsageSince(d, s.workspace.id, since),
  ]);
  const conns = all.filter((c) => c.status !== "revoked");
  const active = conns.some((c) => c.status === "connected");
  const tokens = budgets.find((b) => b.kind === "ai_tokens");
  const cents = budgets.find((b) => b.kind === "ai_cost_cents");
  const gateway = process.env.SITESENSE_ANTHROPIC_BASE_URL ? anthropicEndpoints().base : null;

  return (
    <>
      <PageHeader title="AI" description={<>SiteSense can use Claude through the Anthropic API to draft text that a person reviews. Nothing is generated unless a connection is active <em>and</em> the AI budgets allow it, and every call is logged here with its tokens, cost and outcome. Anything generated is labelled with the model and date and is never published automatically.</>} />

      <Panel title="Status" className="mb-5">
        <p className="text-[13px]">
          {active
            ? <>Connected. This adapter was built and tested against a local copy of Anthropic&apos;s documented API; it has not been verified against Anthropic itself.</>
            : <><strong>Built, needs an Anthropic API key to connect.</strong> Create a key in the Claude Console (platform.claude.com) and add it below. Calls cost money on your Anthropic account.</>}
        </p>
        {gateway && <p className="mt-2 text-[12.5px] text-medium">Calls go to <span className="font-mono">{gateway}</span> (SITESENSE_ANTHROPIC_BASE_URL), not to api.anthropic.com.</p>}
        <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="Calls, last 30 days" value={usage.calls} />
          <Stat label="Answered" value={usage.ok} />
          <Stat label="Tokens, last 30 days" value={usage.tokens.toLocaleString("en-US")} />
          <Stat label="Cost, last 30 days" value={formatUsd(usage.costMicroUsd)} />
        </div>
      </Panel>

      <Panel title="Budgets" className="mb-5">
        <p className="mb-2 text-[13px] text-muted">Before each call SiteSense reserves the most it could use (the prompt, estimated high, plus every output token allowed) and refuses the call if either budget would be exceeded. After the call the budgets are corrected to what Anthropic reported. Both are 0 by default, which keeps AI off.</p>
        <ul className="space-y-1 text-[13px]">
          <li><span className="font-mono text-[12px]">ai_tokens</span>: {tokens ? `${tokens.used.toLocaleString("en-US")} of ${tokens.limit.toLocaleString("en-US")} per ${tokens.period}` : "missing"}</li>
          <li><span className="font-mono text-[12px]">ai_cost_cents</span>: {cents ? `${cents.used.toLocaleString("en-US")} of ${cents.limit.toLocaleString("en-US")} US cents per ${cents.period}` : "missing"}</li>
        </ul>
        <p className="mt-2 text-[13px]">{s.can("policy.manage") ? <Link className="text-accent hover:underline" href="/app/automation/policies">Change the limits under Policies &amp; budgets</Link> : "An owner or admin can change the limits under Policies & budgets."}</p>
      </Panel>

      <Panel title="Add an Anthropic connection" className="mb-5">
        <ConnectAnthropicForm />
        <p className="mt-3 text-[12px] text-muted">List prices from <span className="break-all">{ANTHROPIC_PRICES_SOURCE}</span>, checked on {ANTHROPIC_PRICES_CHECKED}: {ANTHROPIC_MODELS.map((m) => `${m.name} $${m.pricing.input} / $${m.pricing.output}`).join("; ")} per million input / output tokens. Prompt-cache reads and writes are costed too. If Anthropic changes its prices, enter the new ones on the connection.</p>
      </Panel>

      <Panel title="Connections" className="mb-5">
        {conns.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Connection</th><th>Status</th><th>Last check</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{conns.map((c) => {
              const cfg = anthropicSettings(c.config);
              const h = health.find((x) => x.connectionId === c.id);
              const on = c.status === "connected";
              return (
                <tr key={c.id}>
                  <td>
                    <span className="break-all">{c.label}</span>
                    <span className="block font-mono text-[11.5px] text-muted">{cfg.model}</span>
                    <span className="block text-[12px] text-muted">${cfg.pricing.input} / ${cfg.pricing.output} per million tokens{cfg.customPricing ? " (entered)" : " (list price)"}; up to {cfg.maxOutputTokens.toLocaleString("en-US")} output tokens; {cfg.timeoutMs / 1000} s timeout</span>
                  </td>
                  <td>
                    {on ? <span className="text-ok">on</span> : c.status === "error" ? <span className="text-critical">failing</span> : <span className="text-critical">off</span>}
                    {c.lastError && <span className="block break-words text-[12px] text-muted">{c.lastError}</span>}
                    <span className="block text-[12px] text-muted">last answer {ago(c.lastSuccessAt)}</span>
                  </td>
                  <td>{h ? <><StatusText status={h.state} /><span className="block text-[12px] text-muted">{h.detail}</span><span className="block text-[12px] text-muted">{ago(h.checkedAt)}</span></> : <span className="text-muted">not checked yet</span>}</td>
                  <td>
                    <div className="flex flex-wrap justify-end gap-2">
                      <form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value="anthropic" /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check connection</button></form>
                      <form action={toggleAnthropicAction}><input type="hidden" name="connectionId" value={c.id} /><input type="hidden" name="enable" value={on ? "0" : "1"} /><button className={buttonClass.secondary} type="submit">{on ? "Turn off" : "Turn on"}</button></form>
                      <form action={removeAnthropicAction}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>
                    </div>
                  </td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No connections. Removing one erases the key from SiteSense; to revoke the key itself, delete it in the Claude Console.</p>}
        {active && <div className="mt-4 border-t border-line pt-4"><TestPromptForm /></div>}
      </Panel>

      <Panel title="Recent AI calls">
        {recent.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>When</th><th>Purpose</th><th>Model</th><th>Outcome</th><th>Tokens (in / out)</th><th>Cost</th><th>Time</th><th>Request</th></tr></thead>
            <tbody>{recent.map((c) => (
              <tr key={c.id}>
                <td className="whitespace-nowrap text-muted">{ago(c.createdAt)}</td>
                <td className="font-mono text-[12px]">{c.purpose}</td>
                <td className="font-mono text-[12px]">{c.model}</td>
                <td><span className={c.outcome === "ok" ? "text-ok" : c.outcome === "budget" || c.outcome === "not-connected" ? "text-muted" : "text-critical"}>{OUTCOME_TEXT[c.outcome] ?? c.outcome}</span>{c.errorMessage && <span className="block max-w-[320px] break-words text-[12px] text-muted">{c.errorMessage}</span>}</td>
                <td className="tabular-nums">{(c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens).toLocaleString("en-US")} / {c.outputTokens.toLocaleString("en-US")}</td>
                <td className="tabular-nums">{formatUsd(c.costMicroUsd)}</td>
                <td className="tabular-nums text-muted">{c.attempts ? `${(c.latencyMs / 1000).toFixed(1)} s${c.attempts > 1 ? `, ${c.attempts} tries` : ""}` : ""}</td>
                <td className="font-mono text-[11px] text-muted"><span className="block break-all">{c.requestId ?? ""}</span><span className="block" title="SHA-256 of the prompt">prompt {c.promptHash.slice(0, 12)}</span></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No AI calls yet.</p>}
      </Panel>
    </>
  );
}
