import Link from "next/link";
import { CATEGORY_LABELS, overview, PROVIDERS, searchConsoleSetup, type PlannedProvider } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { buttonClass, PageHeader, Panel, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction } from "../../actions";

export const metadata = { title: "Integrations" };
export const dynamic = "force-dynamic";

export default async function IntegrationsPage() {
  const s = await requireSession();
  const canManage = s.can("integration.manage");
  const secretKey = process.env.SITESENSE_SECRET_KEY ?? "";
  const providers = canManage ? await overview({ db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey }) : [];
  const planned = PROVIDERS.filter((p): p is PlannedProvider => p.kind === "planned");
  const available = PROVIDERS.filter((p) => p.kind === "available");
  const gscReady = searchConsoleSetup().missing.length === 0;

  return (
    <>
      <PageHeader title="Integrations" description={<>This build has adapters for {available.map((p) => p.name).join(", ")}. Google Search Console additionally needs a Google OAuth client set up by the server&apos;s administrator{gscReady ? " (done on this server)" : " (not done on this server yet)"}, and has only been tested against a local copy of Google&apos;s API. The providers under "Not available yet" have no adapter, so they cannot be connected; each lists what building it needs. Saved credentials are encrypted (AES-256-GCM) and never shown again.</>} />

      {canManage ? providers.map(({ provider, connections }) => (
        <Panel key={provider.id} className="mb-5" title={provider.name} action={provider.managePath && <Link className={buttonClass.secondary} href={provider.managePath}>Manage {provider.name.toLowerCase()}</Link>}>
          <p className="mb-3 text-[13px] text-muted">{provider.description}</p>
          {connections.length ? (
            <div className="table-wrap"><table className="data">
              <thead><tr><th>Connection</th><th>State</th><th>Health</th><th>Checked</th><th><span className="sr-only">Check health</span></th></tr></thead>
              <tbody>{connections.map((c) => (
                <tr key={c.id}>
                  <td><span className="break-all">{c.label}</span>{c.facts.map((f) => <span key={f} className="block text-[12px] text-muted">{f}</span>)}</td>
                  <td><StatusText status={c.state} /></td>
                  <td>{c.health ? <><StatusText status={c.health.state} /><span className="block text-[12px] text-muted">{c.health.detail}</span></> : <span className="text-muted">not checked yet</span>}</td>
                  <td className="text-muted">{c.health ? ago(c.health.checkedAt) : ""}</td>
                  <td className="text-right"><form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value={provider.id} /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check now</button></form></td>
                </tr>
              ))}</tbody>
            </table></div>
          ) : <p className="text-[13px] text-muted">No connections yet.{provider.managePath && <> Add one on the <Link className="text-accent hover:underline" href={provider.managePath}>{provider.name.toLowerCase()} page</Link>.</>}</p>}
        </Panel>
      )) : (
        <Panel className="mb-5" title="Connected integrations"><p className="text-[13px] text-muted">Only owners and admins can see and manage connections.</p></Panel>
      )}

      <Panel title="Not available yet">
        <div className="table-wrap"><table className="data">
          <thead><tr><th>Group</th><th>Provider</th><th>What building it needs</th></tr></thead>
          <tbody>{planned.map((p, i) => (
            <tr key={p.id}>
              <td className="text-muted">{i === 0 || planned[i - 1]!.category !== p.category ? CATEGORY_LABELS[p.category] : ""}</td>
              <td>{p.name}</td>
              <td className="text-[12.5px] text-muted">{p.requirement}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </Panel>
    </>
  );
}
