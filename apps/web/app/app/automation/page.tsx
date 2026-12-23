import Link from "next/link";
import * as repo from "@sitesense/database";
import { OPERATIONS } from "@sitesense/autopilot";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { buttonClass, Empty, PageHeader, Panel, StatusText } from "@/components/ui";
import { approveAction, cancelAction } from "../actions";

export const metadata = { title: "AutoPilot" };

export default async function AutomationPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const sp = await searchParams;
  const s = await requireSession();
  const d = await db();
  const pending = await repo.listActions(d, s.workspace.id, { status: ["awaiting_approval"] });
  const filter = sp.status ? [sp.status] : undefined;
  const actions = await repo.listActions(d, s.workspace.id, { status: filter, limit: 100 });
  return (
    <>
      <PageHeader title="AutoPilot" description={<>Every action goes through the same path: proposed, checked against policy and budgets, approved (automatically or by a person), queued, executed, then verified. Workspace autonomy is <Link href="/app/automation/policies" className="text-accent hover:underline">{s.workspace.autonomy}</Link>.</>} />

      <Panel title={`Waiting for approval (${pending.length})`} className="mb-5">
        {pending.length ? (
          <ul className="-my-2 divide-y divide-line">
            {pending.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <Link href={`/app/automation/${a.id}`} className="font-medium hover:underline">{a.title}</Link>
                  <p className="text-[12px] text-muted">{a.agent}, risk {a.risk}, {ago(a.createdAt)}. {((a.authorization as { reasons?: string[] })?.reasons ?? []).join(" ")}</p>
                </div>
                {s.can("action.approve") && (
                  <div className="flex gap-2">
                    <form action={approveAction}><input type="hidden" name="actionId" value={a.id} /><button className={buttonClass.primary} type="submit">Approve</button></form>
                    <form action={cancelAction}><input type="hidden" name="actionId" value={a.id} /><button className={buttonClass.secondary} type="submit">Cancel</button></form>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">Nothing needs a decision.</p>}
      </Panel>

      <div className="mb-2 flex flex-wrap items-center gap-1 text-[12px]">
        <span className="mr-1 text-muted">Show</span>
        {["", "queued", "running", "succeeded", "failed", "cancelled", "unsupported"].map((st) => (
          <Link key={st} href={st ? `/app/automation?status=${st}` : "/app/automation"} aria-current={(sp.status ?? "") === st ? "page" : undefined}
            className={`rounded px-2 py-1 ${(sp.status ?? "") === st ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}>{st || "all"}</Link>
        ))}
      </div>
      {actions.length ? (
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Action</th><th>Status</th><th>Agent</th><th>Trigger</th><th>Attempts</th><th>Updated</th></tr></thead>
            <tbody>
              {actions.map((a) => (
                <tr key={a.id}>
                  <td><Link className="hover:underline" href={`/app/automation/${a.id}`}>{a.title}</Link> <span className="font-mono text-[11px] text-muted">{a.actionType}</span></td>
                  <td><StatusText status={a.status} /></td>
                  <td className="text-muted">{a.agent}</td>
                  <td className="text-muted">{a.trigger}</td>
                  <td className="tabular-nums">{a.attempts}</td>
                  <td className="text-muted">{ago(a.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="No actions" />}

      <Panel title="Operations AutoPilot can execute" className="mt-5">
        <p className="mb-2 text-[13px] text-muted">Agents can only propose these typed operations. They cannot run commands or change their own permissions. Website-changing remediations are not implemented yet, so findings stay recommendations.</p>
        <ul className="space-y-1 text-[13px]">{Object.values(OPERATIONS).map((o) => <li key={o.type}><span className="font-mono text-[12px]">{o.type}</span> by {o.agent}, risk {o.risk}, {o.mutates ? "changes external state" : "read-only for the website"}. {o.expectedResult}.</li>)}</ul>
      </Panel>
    </>
  );
}
