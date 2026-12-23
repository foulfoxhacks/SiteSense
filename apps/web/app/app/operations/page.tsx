import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db, getDb } from "@/lib/db";
import { readIncidents, readRecoveryStatus } from "@/lib/recovery";
import { ago } from "@/lib/format";
import { buttonClass, Empty, PageHeader, Panel, StatusText } from "@/components/ui";
import { reenablePluginAction } from "../actions";
import { isolationSupport } from "@sitesense/plugins";

export const metadata = { title: "Health & recovery" };
export const dynamic = "force-dynamic";

export default async function OperationsPage() {
  const s = await requireSession();
  const h = await getDb();
  const t0 = Date.now();
  let dbOk = true, dbErr = "";
  try { await repo.ping(h.db); } catch (e) { dbOk = false; dbErr = (e as Error).message; }
  const dbMs = Date.now() - t0;
  const admin = s.role === "owner" || s.role === "admin";
  const [queue, jobs, workers, plugins] = await Promise.all([repo.queueStats(await db()), repo.listJobs(await db(), s.workspace.id, 20), admin ? repo.listWorkers(await db(), 20) : Promise.resolve([]), admin ? repo.listPluginStatus(await db(), 200) : Promise.resolve([])]);
  const iso = admin && plugins.length ? isolationSupport() : null;
  const rec = readRecoveryStatus();
  const incidents = readIncidents(30);
  const mem = process.memoryUsage();
  return (
    <>
      <meta httpEquiv="refresh" content="15" />
      <PageHeader title="Health & recovery" description="The recovery supervisor runs as its own process and writes its state to files, so this page still reports it when the database is unavailable. It refreshes every 15 seconds." />
      <div className="mb-5 grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-3">
        <Panel title="Web process">
          <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-y-1 text-[13px]">
            <dt className="text-muted">Database</dt><dd className={dbOk ? "text-ok" : "text-critical"}>{dbOk ? `reachable, ${dbMs} ms (${h.driver})` : `unreachable: ${dbErr}`}</dd>
            <dt className="text-muted">Worker</dt><dd>{process.env.SITESENSE_EMBEDDED_WORKER === "1" ? "embedded in this process" : "separate process"}</dd>
            <dt className="text-muted">Memory (RSS)</dt><dd className="tabular-nums">{(mem.rss / 1048576).toFixed(0)} MB</dd>
            <dt className="text-muted">Uptime</dt><dd className="tabular-nums">{Math.round(process.uptime() / 60)} min</dd>
            <dt className="text-muted">Node.js</dt><dd>{process.version}</dd>
          </dl>
        </Panel>
        <Panel title="Job queue">
          <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-y-1 text-[13px]">
            {["queued", "running", "succeeded", "failed", "dead", "cancelled"].flatMap((k) => [<dt key={k} className="text-muted">{k}</dt>, <dd key={k + "v"} className={`tabular-nums ${k === "dead" && queue.byStatus[k] ? "text-critical" : ""}`}>{queue.byStatus[k] ?? 0}</dd>])}
            <dt className="text-muted">Expired leases</dt><dd className={queue.expiredLeases ? "text-medium" : ""}>{queue.expiredLeases}{queue.expiredLeases ? " (a worker stopped mid-job; the job will be reclaimed)" : ""}</dd>
          </dl>
        </Panel>
        <Panel title="Recovery supervisor">
          {rec ? (
            <>
              <p className="mb-2 text-[12px] text-muted">Last report {ago(rec.updatedAt)}{Date.now() - Date.parse(rec.updatedAt) > 120_000 ? ". The supervisor appears to have stopped." : "."}</p>
              <ul className="space-y-2 text-[13px]">{rec.processes.map((p) => (
                <li key={p.name}><span className="font-medium">{p.name}</span>: {p.running ? <span className="text-ok">running</span> : <span className="text-critical">stopped</span>}, pid {p.pid ?? "–"}, circuit {p.circuit}, {p.restartsInWindow} restarts in window
                  {p.lastProbe && <p className={`text-[12px] ${p.lastProbe.ok ? "text-muted" : "text-critical"}`}>Probe {p.lastProbe.ok ? "passed" : "failed"} {ago(p.lastProbe.at)}: {p.lastProbe.detail.slice(0, 120)}</p>}</li>
              ))}</ul>
            </>
          ) : <p className="text-[13px] text-muted">Not running. Start SiteSense with <code className="font-mono">sitesense start</code> to supervise the web app and worker.</p>}
        </Panel>
      </div>

      <Panel title="Incidents" className="mb-5">
        {incidents.length ? (
          <ul className="-my-2 divide-y divide-line">
            {incidents.map((i) => (
              <li key={i.id} className="py-2.5 text-[13px]">
                <details>
                  <summary className="cursor-pointer"><span className={i.status === "resolved" ? "text-ok" : "text-critical"}>{i.status}</span> <span className="font-medium">{i.title}</span> <span className="text-muted">({i.severity}, opened {ago(i.openedAt)})</span></summary>
                  <div className="mt-2 space-y-2 pl-4">
                    {i.summary && <p>{i.summary}</p>}
                    <div><h3 className="text-[12px] font-medium text-muted">Evidence</h3><ul className="font-mono text-[11.5px]">{i.evidence.map((e, n) => <li key={n}>{new Date(e.at).toLocaleTimeString()} {e.detail}</li>)}</ul></div>
                    <div><h3 className="text-[12px] font-medium text-muted">Recovery actions</h3><ul className="font-mono text-[11.5px]">{i.recoveryActions.map((a, n) => <li key={n}>{new Date(a.at).toLocaleTimeString()} {a.action}</li>)}{!i.recoveryActions.length && <li>none</li>}</ul></div>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">No incidents recorded.</p>}
      </Panel>

      {admin && (
        <Panel title="Workers" className="mb-5">
          {workers.length ? (
            <div className="table-wrap"><table className="data">
              <thead><tr><th>Worker</th><th>State</th><th>Current job</th><th>Succeeded</th><th>Failed</th><th>Last report</th><th>Started</th></tr></thead>
              <tbody>{workers.map((w) => (
                <tr key={w.id}>
                  <td className="font-mono text-[12px]">{w.id}</td>
                  <td className={w.state === "running" ? "text-ok" : w.state === "lost" ? "text-critical" : "text-muted"}>{w.state === "lost" ? "lost (no report for over 90 s)" : w.state}</td>
                  <td className="font-mono text-[12px]">{w.currentJobId ? w.currentJobId.slice(0, 8) : "idle"}</td>
                  <td className="tabular-nums">{w.jobsSucceeded}</td>
                  <td className="tabular-nums">{w.jobsFailed}</td>
                  <td className="text-muted">{ago(w.lastBeatAt)}</td>
                  <td className="text-muted">{ago(w.startedAt)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          ) : <p className="text-[13px] text-muted">No worker has registered yet. Workers register when they start.</p>}
        </Panel>
      )}

      {admin && plugins.length > 0 && (
        <Panel title="Plugins" className="mb-5">
          <p className="mb-2 text-[12px] text-muted">
            As reported by each process. Untrusted plugins run isolated in their own process; see docs/plugins.md.
            {iso && <> This web process: Node.js {iso.node}, network for isolated plugins {iso.nativeNetworkDenial ? "denied by Node.js" : "blocked by SiteSense's guard only (needs allowWeakNetworkIsolation)"}.</>}
          </p>
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Plugin</th><th>Process</th><th>Mode</th><th>Health</th><th>Decision</th><th>Reported</th></tr></thead>
            <tbody>{plugins.map((p) => {
              const h = p.health as null | { runs: number; failures: number; crashes: number; timeouts: number; memoryKills: number; outputKills: number; protocolViolations: number; disabled: boolean; disabledReason: string | null; lastError: string | null };
              return (
                <tr key={p.id}>
                  <td><span className="font-medium">{p.name}</span> <span className="text-muted">{p.version}</span></td>
                  <td className="font-mono text-[12px]">{p.processKind} {p.processId}</td>
                  <td className={p.mode === "refused" ? "text-critical" : p.mode === "trusted" ? "text-medium" : "text-ok"}>{p.mode === "trusted" ? "trusted (full privileges)" : p.mode}</td>
                  <td className="text-[12px]">{h ? (
                    <>
                      <span className={h.disabled ? "text-critical" : ""}>{h.disabled ? "disabled" : "enabled"}</span>, {h.runs} runs, {h.failures} failures
                      {h.failures > 0 && <span className="text-muted"> ({h.crashes} crashes, {h.timeouts} timeouts, {h.memoryKills} memory, {h.outputKills} output, {h.protocolViolations} protocol)</span>}
                      {(h.disabledReason ?? h.lastError) && <p className="text-critical">{(h.disabledReason ?? h.lastError)!.slice(0, 200)}</p>}
                      {h.disabled && s.can("integration.manage") && <form action={reenablePluginAction} className="mt-1"><input type="hidden" name="name" value={p.name} /><button className={buttonClass.secondary} type="submit">Re-enable in all processes</button></form>}
                    </>
                  ) : <span className="text-muted">–</span>}</td>
                  <td className="max-w-[420px] text-[12px]">{p.decision}</td>
                  <td className="text-muted">{ago(p.updatedAt)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
          <p className="mt-2 text-[12px] text-muted">A plugin disabled after repeated failures stays disabled until an administrator re-enables it (every process picks the request up within about 10 seconds) or the process restarts. Re-enabling does not skip the integrity check: changed files disable it again at its next start.</p>
        </Panel>
      )}

      <Panel title="Recent jobs in this workspace">
        {jobs.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Type</th><th>Status</th><th>Attempts</th><th>Created</th><th>Last error</th></tr></thead>
            <tbody>{jobs.map((j) => <tr key={j.id}><td className="font-mono text-[12px]">{j.type}</td><td><StatusText status={j.status} />{j.cancelRequested && j.status === "running" ? <span className="ml-1 text-[12px] text-muted">(cancel requested)</span> : null}</td><td className="tabular-nums">{j.attempts}/{j.maxAttempts}</td><td className="text-muted">{ago(j.createdAt)}</td><td className="max-w-[420px] text-[12px] text-critical">{j.lastError ?? ""}</td></tr>)}</tbody>
          </table></div>
        ) : <Empty title="No jobs yet" />}
      </Panel>
    </>
  );
}
