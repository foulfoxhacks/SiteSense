import * as repo from "@sitesense/database";
import { smtpSettings } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { CreateEmailForm } from "@/components/forms";
import { buttonClass, Denied, PageHeader, Panel, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction, removeEmailAction, testEmailAction, toggleEmailAction } from "../../actions";
import { privateNetworkBadge } from "@/lib/private-network";

export const metadata = { title: "Email" };
export const dynamic = "force-dynamic";

export default async function EmailPage() {
  const s = await requireSession();
  if (!s.can("integration.manage")) return (<><PageHeader title="Email" /><Denied permission="integration.manage" /></>);
  const d = await db();
  const [all, deliveries, health] = await Promise.all([
    repo.listIntegrations(d, s.workspace.id, repo.SMTP_PROVIDER),
    repo.listEmailDeliveries(d, s.workspace.id, 30),
    repo.listIntegrationHealth(d, s.workspace.id, repo.SMTP_PROVIDER),
  ]);
  const conns = all.filter((c) => c.status !== "revoked");
  return (
    <>
      <PageHeader title="Email" description={<>SiteSense emails each subscribed notification through your own SMTP server. Passwords are encrypted and never shown again, and are only sent over an encrypted connection. Failed emails are retried 5 times with backoff, unless the server refuses them outright; a connection is switched off after {repo.EMAIL_DISABLE_AFTER} failed emails in a row.</>} />
      <Panel title="Add an email connection" className="mb-5"><CreateEmailForm /></Panel>

      <Panel title="Connections" className="mb-5">
        {conns.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Connection</th><th>Recipients</th><th>Status</th><th>Last check</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{conns.map((c) => {
              const cfg = smtpSettings(c.config);
              const h = health.find((x) => x.connectionId === c.id);
              const on = c.status === "connected";
              return (
                <tr key={c.id}>
                  <td>
                    <span className="break-all">{c.label}</span>
                    <span className="block break-all font-mono text-[11.5px] text-muted">{cfg.host}:{cfg.port} · {cfg.security}{cfg.username ? ` · signs in as ${cfg.username}` : ""}</span>
                    <span className="block font-mono text-[11.5px] text-muted">{cfg.events.join(", ")}</span>
                    {cfg.allowPrivateNetwork && <span className="block text-[12px] text-medium">{privateNetworkBadge()}</span>}
                  </td>
                  <td className="break-all text-[12.5px]">{cfg.recipients.join(", ")}</td>
                  <td>
                    {on ? <span className="text-ok">on</span> : <span className="text-critical">off</span>}
                    {c.consecutiveFailures > 0 && <span className="block text-[12px] text-muted">{c.consecutiveFailures} failed in a row</span>}
                    <span className="block text-[12px] text-muted">last sent {ago(c.lastSuccessAt)}</span>
                  </td>
                  <td>{h ? <><StatusText status={h.state} /><span className="block text-[12px] text-muted">{h.detail}</span><span className="block text-[12px] text-muted">{ago(h.checkedAt)}</span></> : <span className="text-muted">not checked yet</span>}</td>
                  <td>
                    <div className="flex flex-wrap justify-end gap-2">
                      {on && <form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value="smtp" /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check connection</button></form>}
                      {on && <form action={testEmailAction}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.secondary} type="submit">Send test</button></form>}
                      <form action={toggleEmailAction}><input type="hidden" name="connectionId" value={c.id} /><input type="hidden" name="enable" value={on ? "0" : "1"} /><button className={buttonClass.secondary} type="submit">{on ? "Turn off" : "Turn on"}</button></form>
                      <form action={removeEmailAction}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>
                    </div>
                  </td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No email connections yet. Add your SMTP server above to receive notifications by email.</p>}
      </Panel>

      <Panel title="Recent emails">
        {deliveries.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Event</th><th>Connection</th><th>Status</th><th>Attempts</th><th>Server reply</th><th>When</th></tr></thead>
            <tbody>{deliveries.map(({ d: x, label }) => (
              <tr key={x.id}>
                <td className="font-mono text-[12px]">{x.event}</td>
                <td className="max-w-[260px] break-all text-[12px] text-muted">{label}</td>
                <td><StatusText status={x.status} /></td>
                <td className="tabular-nums">{x.attempts}</td>
                <td className="text-[12px]">{x.replyCode ? `SMTP ${x.replyCode}` : ""}{x.error && <span className={`block break-words ${x.status === "succeeded" ? "text-muted" : "text-critical"}`}>{x.error}</span>}</td>
                <td className="text-muted">{ago(x.createdAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No emails sent yet.</p>}
      </Panel>
    </>
  );
}
