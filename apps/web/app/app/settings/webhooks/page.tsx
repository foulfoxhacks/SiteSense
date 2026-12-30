import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { CreateWebhookForm } from "@/components/forms";
import { buttonClass, Denied, PageHeader, Panel, StatusText } from "@/components/ui";
import { deleteWebhookAction, testWebhookAction, toggleWebhookAction } from "../../actions";
import { privateNetworkBadge } from "@/lib/private-network";

export const metadata = { title: "Webhooks" };
export const dynamic = "force-dynamic";

export default async function WebhooksPage() {
  const s = await requireSession();
  if (!s.can("integration.manage")) return (<><PageHeader title="Webhooks" /><Denied permission="integration.manage" /></>);
  const d = await db();
  const [hooks, deliveries] = await Promise.all([repo.listWebhooks(d, s.workspace.id), repo.listDeliveries(d, s.workspace.id, 30)]);
  return (
    <>
      <PageHeader title="Webhooks" description={<>SiteSense sends a signed JSON <code className="font-mono">POST</code> for each subscribed notification. Verify the <code className="font-mono">X-SiteSense-Signature</code> header with the signing secret (see docs/api.md). Failed deliveries are retried 5 times with backoff; a webhook is switched off after {repo.WEBHOOK_DISABLE_AFTER} failed deliveries in a row.</>} />
      <Panel title="Add a webhook" className="mb-5"><CreateWebhookForm /></Panel>

      <Panel title="Endpoints" className="mb-5">
        {hooks.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Endpoint</th><th>Events</th><th>Status</th><th>Last delivery</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{hooks.map((w) => (
              <tr key={w.id}>
                <td><span className="break-all font-mono text-[12px]">{w.url}</span>{w.description && <span className="block text-[12px] text-muted">{w.description}</span>}{w.allowPrivateNetwork && <span className="block text-[12px] text-medium">{privateNetworkBadge()}</span>}</td>
                <td className="font-mono text-[11.5px]">{w.events.join(", ")}</td>
                <td>{w.enabled ? <span className="text-ok">on</span> : <span className="text-critical">off</span>}{w.consecutiveFailures > 0 && <span className="block text-[12px] text-muted">{w.consecutiveFailures} failed in a row</span>}</td>
                <td className="text-muted">{ago(w.lastDeliveryAt)}</td>
                <td>
                  <div className="flex flex-wrap justify-end gap-2">
                    {w.enabled && <form action={testWebhookAction}><input type="hidden" name="webhookId" value={w.id} /><button className={buttonClass.secondary} type="submit">Send test</button></form>}
                    <form action={toggleWebhookAction}><input type="hidden" name="webhookId" value={w.id} /><input type="hidden" name="enable" value={w.enabled ? "0" : "1"} /><button className={buttonClass.secondary} type="submit">{w.enabled ? "Turn off" : "Turn on"}</button></form>
                    <form action={deleteWebhookAction}><input type="hidden" name="webhookId" value={w.id} /><button className={buttonClass.danger} type="submit">Delete</button></form>
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No webhooks yet. Add an endpoint above to receive notifications outside SiteSense.</p>}
      </Panel>

      <Panel title="Recent deliveries">
        {deliveries.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Event</th><th>Endpoint</th><th>Status</th><th>Attempts</th><th>Response</th><th>When</th></tr></thead>
            <tbody>{deliveries.map(({ d: x, url }) => (
              <tr key={x.id}>
                <td className="font-mono text-[12px]">{x.event}</td>
                <td className="max-w-[260px] break-all font-mono text-[11.5px] text-muted">{url}</td>
                <td><StatusText status={x.status} /></td>
                <td className="tabular-nums">{x.attempts}</td>
                <td className="text-[12px]">{x.responseStatus ? `HTTP ${x.responseStatus}` : ""}{x.error && <span className="block text-critical">{x.error}</span>}</td>
                <td className="text-muted">{ago(x.createdAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No deliveries yet.</p>}
      </Panel>
    </>
  );
}
