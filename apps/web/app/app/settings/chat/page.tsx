import * as repo from "@sitesense/database";
import { chatEndpoints } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { ConnectChatForm } from "@/components/growth-forms";
import { buttonClass, Denied, PageHeader, Panel, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction } from "../../actions";
import { removeChatAction, testChatAction, toggleChatAction } from "./actions";

export const metadata = { title: "Discord and Telegram" };
export const dynamic = "force-dynamic";

const NAMES: Record<string, string> = { discord: "Discord", telegram: "Telegram" };

export default async function ChatPage() {
  const s = await requireSession();
  if (!s.can("integration.manage")) return (<><PageHeader title="Discord and Telegram" /><Denied permission="integration.manage" /></>);
  const d = await db();
  const [all, health, deliveries] = await Promise.all([repo.listIntegrations(d, s.workspace.id), repo.listIntegrationHealth(d, s.workspace.id), repo.listChatDeliveries(d, s.workspace.id, 30)]);
  const conns = all.filter((c) => (c.provider === "discord" || c.provider === "telegram") && c.status !== "revoked");
  const ep = chatEndpoints();
  const custom = [ep.discord !== "https://discord.com/api" && `Discord calls go to ${ep.discord}`, ep.telegram !== "https://api.telegram.org" && `Telegram calls go to ${ep.telegram}`].filter(Boolean);
  return (
    <>
      <PageHeader title="Discord and Telegram" description="Post SiteSense notifications to a Discord channel or a Telegram chat. Posts are plain text, with mentions switched off, and are retried with backoff. Built and tested against local copies of the documented Discord and Telegram APIs; not yet verified against either service, and each needs a webhook or bot token to connect." />
      {custom.length > 0 && <p role="note" className="mb-4 rounded border border-line bg-raised px-3 py-2 text-[13px]">{custom.join(". ")} (set by the server operator).</p>}
      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <Panel title="Add a Discord channel"><ConnectChatForm provider="discord" /></Panel>
        <Panel title="Add a Telegram chat"><ConnectChatForm provider="telegram" /></Panel>
      </div>
      <Panel title="Connections" className="mb-5">
        {conns.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Connection</th><th>Status</th><th>Last check</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{conns.map((c) => {
              const h = health.find((x) => x.connectionId === c.id);
              const on = c.status === "connected";
              const events = Array.isArray(c.config.events) ? (c.config.events as string[]).join(", ") : "";
              return (
                <tr key={c.id}>
                  <td><span className="break-all">{c.label}</span><span className="block text-[12px] text-muted">{NAMES[c.provider]}{c.provider === "telegram" ? `, chat ${String(c.config.chatId)}` : ""}; events: {events}</span></td>
                  <td>
                    {on ? <span className="text-ok">on</span> : c.status === "error" ? <span className="text-critical">failing</span> : <span className="text-critical">off</span>}
                    {c.lastError && <span className="block break-words text-[12px] text-muted">{c.lastError}</span>}
                    <span className="block text-[12px] text-muted">last post {ago(c.lastSuccessAt)}</span>
                  </td>
                  <td>{h ? <><StatusText status={h.state} /><span className="block text-[12px] text-muted">{h.detail}</span><span className="block text-[12px] text-muted">{ago(h.checkedAt)}</span></> : <span className="text-muted">not checked yet</span>}</td>
                  <td>
                    <div className="flex flex-wrap justify-end gap-2">
                      <form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value={c.provider} /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check connection</button></form>
                      {on && <form action={testChatAction}><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Send test message</button></form>}
                      <form action={toggleChatAction}><input type="hidden" name="provider" value={c.provider} /><input type="hidden" name="connectionId" value={c.id} /><input type="hidden" name="enable" value={on ? "0" : "1"} /><button className={buttonClass.secondary} type="submit">{on ? "Turn off" : "Turn on"}</button></form>
                      <form action={removeChatAction}><input type="hidden" name="provider" value={c.provider} /><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>
                    </div>
                  </td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No connections. Removing one erases its webhook URL or bot token from SiteSense; delete the webhook in Discord or revoke the token with @BotFather to stop it there too.</p>}
      </Panel>
      <Panel title="Recent posts">
        {deliveries.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>When</th><th>Connection</th><th>Event</th><th>Status</th><th>Tries</th><th>Answer</th></tr></thead>
            <tbody>{deliveries.map(({ d: x, label }) => (
              <tr key={x.id}>
                <td className="whitespace-nowrap">{ago(x.createdAt)}</td>
                <td className="break-all">{label}</td>
                <td className="font-mono text-[12px]">{x.event}</td>
                <td><StatusText status={x.status} /></td>
                <td className="tabular-nums">{x.attempts}</td>
                <td className="max-w-[320px] break-words text-[12px] text-muted">{x.httpStatus ?? ""}{x.error ? ` ${x.error}` : ""}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">Nothing posted yet.</p>}
      </Panel>
    </>
  );
}
