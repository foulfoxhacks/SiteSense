import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { actionJobKey } from "@sitesense/autopilot";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { buttonClass, PageHeader, Panel, StatusText } from "@/components/ui";
import { approveAction, cancelAction } from "../../actions";

export const metadata = { title: "Action" };

export default async function ActionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const a = await repo.getAction(d, s.workspace.id, id);
  if (!a) notFound();
  const events = await repo.actionEventsFor(d, s.workspace.id, id);
  const result = a.result as { crawlId?: string } | null;
  const job = await repo.findJobByIdempotencyKey(d, s.workspace.id, actionJobKey(a.id));
  const stopping = a.status === "running" && job?.cancelRequested;
  const live = ["queued", "running", "verifying", "approved"].includes(a.status);
  return (
    <>
      {live && <meta httpEquiv="refresh" content="3" />}
      <PageHeader title={a.title} crumbs={[{ href: "/app/automation", label: "AutoPilot" }]}
        description={<><StatusText status={a.status} />{stopping && <span className="text-medium"> stop requested; the worker stops at its next check-in</span>}{live && <span className="text-muted"> (this page refreshes every 3 seconds while the action is in progress)</span>}</>}
        actions={<>
          {a.status === "awaiting_approval" && s.can("action.approve") && <form action={approveAction}><input type="hidden" name="actionId" value={a.id} /><button className={buttonClass.primary} type="submit">Approve</button></form>}
          {["awaiting_approval", "approved", "queued"].includes(a.status) && s.can("action.approve") && <form action={cancelAction}><input type="hidden" name="actionId" value={a.id} /><button className={buttonClass.secondary} type="submit">Cancel</button></form>}
          {a.status === "running" && !stopping && s.can("action.approve") && <form action={cancelAction}><input type="hidden" name="actionId" value={a.id} /><button className={buttonClass.secondary} type="submit">Stop</button></form>}
          {result?.crawlId && <Link className={buttonClass.secondary} href={`/app/crawls/${result.crawlId}`}>Open crawl</Link>}
        </>} />
      <div className="grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[1fr_1fr]">
        <Panel title="Timeline">
          <ol className="relative border-l border-line pl-5" aria-live="polite">
            {events.map((e) => (
              <li key={e.id} className="relative pb-3 text-[13px] last:pb-0">
                <span aria-hidden="true" className="absolute -left-[24.5px] top-1.5 h-2 w-2 rounded-full bg-accent" />
                <p><StatusText status={e.toStatus} /> <span className="text-[12px] text-muted">{e.createdAt.toLocaleString()}</span></p>
                <p className="text-muted">{e.message}</p>
              </li>
            ))}
          </ol>
        </Panel>
        <Panel title="Execution record">
          <dl className="grid grid-cols-[130px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]">
            <dt className="text-muted">Action ID</dt><dd className="break-all font-mono text-[12px]">{a.id}</dd>
            <dt className="text-muted">Operation</dt><dd className="font-mono text-[12px]">{a.actionType}</dd>
            <dt className="text-muted">Agent</dt><dd>{a.agent}</dd>
            <dt className="text-muted">Trigger</dt><dd>{a.trigger}</dd>
            <dt className="text-muted">Targets</dt><dd className="break-all font-mono text-[12px]">{a.targets.join(", ")}</dd>
            <dt className="text-muted">Risk</dt><dd>{a.risk}{a.mutates ? ", changes external state" : ", read-only for the target"}</dd>
            <dt className="text-muted">Expected result</dt><dd>{a.expectedResult}</dd>
            <dt className="text-muted">Authorization</dt><dd><pre className="whitespace-pre-wrap break-all font-mono text-[11.5px]">{JSON.stringify(a.authorization, null, 2)}</pre></dd>
            <dt className="text-muted">Budget</dt><dd className="break-all font-mono text-[12px]">{JSON.stringify(a.budget)}</dd>
            <dt className="text-muted">Retry policy</dt><dd className="break-all font-mono text-[12px]">{JSON.stringify(a.retryPolicy)}, attempts so far {a.attempts}</dd>
            <dt className="text-muted">Result</dt><dd><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-[11.5px]">{JSON.stringify(a.result, null, 2) ?? "–"}</pre></dd>
            <dt className="text-muted">Rollback</dt><dd className="text-muted">{a.rollback ? JSON.stringify(a.rollback) : "Not applicable: this operation changes only SiteSense's own records."}</dd>
          </dl>
        </Panel>
      </div>
    </>
  );
}
