import * as repo from "@sitesense/database";
import { PERMISSIONS } from "@sitesense/policies";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { CreateApiKeyForm } from "@/components/forms";
import { buttonClass, Denied, PageHeader, Panel } from "@/components/ui";
import { revokeApiKeyAction } from "../../actions";

export const metadata = { title: "API keys" };

export default async function ApiKeysPage() {
  const s = await requireSession();
  if (!s.can("apikey.manage")) return (<><PageHeader title="API keys" /><Denied permission="apikey.manage" /></>);
  const keys = await repo.listApiKeys(await db(), s.workspace.id);
  const scopes = PERMISSIONS.filter((p) => s.can(p) && p !== "policy.manage" && p !== "user.manage" && p !== "post.publish");
  return (
    <>
      <PageHeader title="API keys" description={<>Keys authenticate the REST API at <code className="font-mono">/api/v1</code> (see <a className="text-accent hover:underline" href="/api/v1/openapi.json">openapi.json</a>). Only a hash is stored. Keys can never manage policies or users.</>} />
      <Panel title="Create a key" className="mb-5"><CreateApiKeyForm scopes={[...scopes]} /></Panel>
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Name</th><th>Prefix</th><th>Scopes</th><th>Last used</th><th>Status</th><th><span className="sr-only">Revoke</span></th></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td className="font-mono text-[12px]">{k.prefix}…</td>
                <td className="font-mono text-[11.5px]">{k.scopes.join(", ")}</td>
                <td className="text-muted">{ago(k.lastUsedAt)}</td>
                <td>{k.revokedAt ? <span className="text-muted">revoked</span> : <span className="text-ok">active</span>}</td>
                <td className="text-right">{!k.revokedAt && <form action={revokeApiKeyAction}><input type="hidden" name="keyId" value={k.id} /><button className={buttonClass.danger} type="submit">Revoke</button></form>}</td>
              </tr>
            ))}
            {!keys.length && <tr><td colSpan={6} className="text-muted">No keys yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
