import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { Empty, PageHeader } from "@/components/ui";

export const metadata = { title: "Activity" };

export default async function ActivityPage() {
  const s = await requireSession();
  const events = await repo.listAuditEvents(await db(), s.workspace.id, 200);
  return (
    <>
      <PageHeader title="Activity" description="The audit trail: who or what did what, and when. It records people, agents, API keys and the system, and cannot be edited from the interface." />
      {events.length ? (
        <ol className="relative space-y-0 border-l border-line pl-5">
          {events.map((e) => (
            <li key={e.id} className="relative py-1.5 text-[13px]">
              <span aria-hidden="true" className="absolute -left-[24.5px] top-3 h-2 w-2 rounded-full border border-line-strong bg-surface" />
              <span className="mr-3 text-[12px] tabular-nums text-muted">{e.createdAt.toLocaleString()}</span>
              <span className="font-mono text-[12px]">{e.action}</span>
              <span className="text-muted"> by {e.actorKind} <span className="font-mono text-[11.5px]">{e.actorId.slice(0, 8)}</span></span>
              {e.target && <span className="text-muted"> on <span className="font-mono text-[11.5px]">{e.target.slice(0, 8)}</span></span>}
              {e.data != null && <span className="ml-2 break-all font-mono text-[11.5px] text-muted">{JSON.stringify(e.data).slice(0, 140)}</span>}
            </li>
          ))}
        </ol>
      ) : <Empty title="No activity recorded yet" />}
    </>
  );
}
