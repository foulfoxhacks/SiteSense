import Link from "next/link";
import * as repo from "@sitesense/database";
import { scoreFinding } from "@sitesense/autopilot";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { resolveCrawl } from "@/lib/crawl-select";
import { shortUrl } from "@/lib/format";
import { CrawlPicker } from "@/components/crawl-picker";
import { Empty, inputClass, PageHeader, Provenance, SeverityBadge } from "@/components/ui";

export const metadata = { title: "Technical audit" };

type SP = { crawl?: string; severity?: string; category?: string; state?: string; q?: string; finding?: string };

export default async function AuditPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const s = await requireSession();
  const d = await db();
  const { crawl, crawls } = await resolveCrawl(d, s.workspace.id, sp.crawl);
  if (!crawl) return (<><PageHeader title="Technical audit" /><Empty title="No completed crawl yet">Run a crawl from Websites; the audit runs automatically when it finishes.</Empty></>);
  const all = await repo.listFindings(d, s.workspace.id, crawl.id);
  const findings = await repo.listFindings(d, s.workspace.id, crawl.id, { severity: sp.severity || undefined, category: sp.category || undefined, state: sp.state || undefined, q: sp.q || undefined });
  const categories = [...new Set(all.map((f) => f.category))].sort();
  const origin = new URL(crawl.startUrl).origin;
  const bySev = (sev: string) => all.filter((f) => f.severity === sev && f.state !== "resolved").length;

  return (
    <>
      <PageHeader title="Technical audit" description="Deterministic checks over the stored crawl. Each finding shows the exact evidence it is based on; nothing here comes from a language model."
        actions={<CrawlPicker crawls={crawls} current={crawl.id} path="/app/audit" />} />
      <p className="mb-3 text-[13px] text-muted" aria-live="polite">
        Open: {(["critical", "high", "medium", "low", "info"] as const).map((sv, i) => <span key={sv}>{i > 0 && ", "}<Link className="hover:text-fg" href={`/app/audit?crawl=${crawl.id}&severity=${sv}`}>{bySev(sv)} {sv}</Link></span>)}.
        {" "}{all.filter((f) => f.state === "resolved").length} resolved since the previous crawl. Showing {findings.length} of {all.length}.
      </p>
      <form action="/app/audit" className="mb-4 flex flex-wrap items-end gap-2">
        <input type="hidden" name="crawl" value={crawl.id} />
        <div className="w-60"><label htmlFor="q" className="sr-only">Search findings</label><input id="q" name="q" defaultValue={sp.q} placeholder="Search findings" className={inputClass} /></div>
        {[
          { id: "severity", label: "Any severity", opts: ["critical", "high", "medium", "low", "info"] },
          { id: "category", label: "Any category", opts: categories },
          { id: "state", label: "Any state", opts: ["new", "persisting", "resolved"] },
        ].map((f) => (
          <span key={f.id}><label htmlFor={f.id} className="sr-only">{f.label}</label>
            <select id={f.id} name={f.id} defaultValue={sp[f.id as keyof SP] ?? ""} className={`${inputClass} w-40`}><option value="">{f.label}</option>{f.opts.map((o) => <option key={o}>{o}</option>)}</select></span>
        ))}
        <button className="h-8 rounded border border-line-strong px-3 text-[13px] hover:bg-raised" type="submit">Apply</button>
        <a className="h-8 rounded px-3 py-1.5 text-[13px] text-muted hover:text-fg" href={`/api/v1/crawls/${crawl.id}/findings?format=csv`}>Export CSV</a>
      </form>

      {findings.length ? (
        <ul className="divide-y divide-line overflow-hidden rounded-md border border-line bg-surface">
          {findings.map((f) => {
            const sc = scoreFinding(f);
            return (
              <li key={f.id} id={`f-${f.id}`}>
                <details open={sp.finding === f.id} className="group">
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-raised">
                    <span aria-hidden="true" className="w-3 text-muted transition-transform group-open:rotate-90">›</span>
                    <SeverityBadge severity={f.severity} />
                    <span className="min-w-0 flex-1 font-medium">{f.title}</span>
                    <span className={`text-[12px] ${f.state === "resolved" ? "text-ok" : f.state === "new" ? "text-accent" : "text-muted"}`}>{f.state}</span>
                    <span className="text-[12px] text-muted">{f.affectedUrls.length} URL{f.affectedUrls.length === 1 ? "" : "s"}</span>
                    <span className="w-16 text-right font-mono text-[11.5px] text-muted" title="Priority score 0–100 from severity, breadth and fix cost">{sc.status === "scored" ? `p${sc.value}` : "p?"}</span>
                  </summary>
                  <div className="grid grid-cols-1 [&>*]:min-w-0 gap-4 border-t border-line bg-canvas/40 px-4 py-3 pl-10 text-[13px] lg:grid-cols-2">
                    <div className="min-w-0 space-y-2">
                      <p className="font-mono text-[11.5px] text-muted">{f.checkId}, {f.category}</p>
                      <div><h3 className="mb-0.5 text-[12px] font-medium text-muted">Fix</h3><p className="max-w-[70ch]">{f.remediation}</p></div>
                      <div><h3 className="mb-0.5 text-[12px] font-medium text-muted">Affected URLs</h3>
                        <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-[11.5px]">{f.affectedUrls.map((u) => <li key={u} className="break-all"><Link className="hover:underline" href={`/app/crawls/${crawl.id}?page=${encodeURIComponent(u)}`}>{shortUrl(u, origin)}</Link></li>)}</ul></div>
                    </div>
                    <div className="min-w-0">
                      <h3 className="mb-0.5 text-[12px] font-medium text-muted">Evidence</h3>
                      <pre className="max-h-56 overflow-auto rounded border border-line bg-canvas p-2 font-mono text-[11.5px] leading-snug whitespace-pre-wrap break-all">{JSON.stringify(f.evidence, null, 2)}</pre>
                      <div className="mt-1.5"><Provenance source="sitesense.site-audit" method={`check ${f.checkId} over crawl ${crawl.id.slice(0, 8)}`} at={f.createdAt} certainty="verified" /></div>
                    </div>
                  </div>
                </details>
              </li>
            );
          })}
        </ul>
      ) : <Empty title="No findings match these filters" />}
    </>
  );
}
