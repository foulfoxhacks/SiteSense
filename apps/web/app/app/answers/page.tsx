import Link from "next/link";
import * as repo from "@sitesense/database";
import type { CrawlPage } from "@sitesense/crawling";
import { analyzeAnswerReadiness } from "@sitesense/content";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { resolveCrawl } from "@/lib/crawl-select";
import { shortUrl } from "@/lib/format";
import { CrawlPicker } from "@/components/crawl-picker";
import { Empty, PageHeader, Panel, SeverityBadge, Stat } from "@/components/ui";

export const metadata = { title: "Answer readiness" };

const STATUS: Record<string, string> = { ready: "Ready", "needs-work": "Needs work", "no-questions": "No questions", recrawl: "Recrawl to check" };
const STATE: Record<string, string> = { concise: "concise", short: "short", long: "long", missing: "no answer" };

export default async function AnswersPage({ searchParams }: { searchParams: Promise<{ crawl?: string }> }) {
  const sp = await searchParams;
  const s = await requireSession();
  const d = await db();
  const { crawl, crawls } = await resolveCrawl(d, s.workspace.id, sp.crawl);
  if (!crawl) return (<><PageHeader title="Answer readiness" /><Empty title="No completed crawl yet" /></>);
  const snaps = (await repo.allPageSnapshots(d, s.workspace.id, crawl.id)).map((r) => r.snapshot as CrawlPage);
  const r = analyzeAnswerReadiness(snaps);
  const origin = new URL(crawl.startUrl).origin;
  const count = (st: string) => r.pages.filter((p) => p.status === st).length;
  const withQuestions = r.pages.filter((p) => p.questions.length || p.faqItems);
  const canDraft = s.can("project.write");
  const draftHref = (url: string, q: string) => `/app/content?crawl=${crawl.id}&page=${encodeURIComponent(url)}&kind=answer&focus=${encodeURIComponent(q)}`;
  return (
    <>
      <PageHeader title="Answer readiness" description="AnswerSense checks how well pages answer questions in a form answer engines and AI assistants can quote: question headings with a short, direct answer under them, FAQ and HowTo markup that matches the visible page, and a clearly declared organization. These checks are deterministic and use no AI. Thresholds: an answer passage of 10 to 80 words counts as concise."
        actions={<CrawlPicker crawls={crawls} current={crawl.id} path="/app/answers" />} />
      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Pages ready" value={count("ready")} />
        <Stat label="Pages needing work" value={count("needs-work")} tone={count("needs-work") ? "warn" : undefined} />
        <Stat label="Pages without questions" value={count("no-questions")} />
        <Stat label="Pages to recrawl" value={count("recrawl")} />
      </div>
      {count("recrawl") > 0 && <p className="mb-4 text-[13px] text-muted">{count("recrawl")} pages come from a crawl made before SiteSense stored headings. Crawl again to check them.</p>}

      <Panel title="Organization" className="mb-5">
        {r.entity.entities.length ? (
          <ul className="space-y-2 text-[13px]">
            {r.entity.entities.map((e) => (
              <li key={`${e.type}:${e.name}`}><span className="font-medium">{e.name}</span> <span className="text-muted">({e.type}, declared on {e.pages.length} page{e.pages.length === 1 ? "" : "s"})</span>
                <span className="block break-all text-[12px] text-muted">{e.sameAs.length ? `sameAs: ${e.sameAs.join(", ")}` : "No sameAs links."}{e.url ? ` URL: ${e.url}` : ""}</span></li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">No Organization or Person markup was found on the crawled pages.</p>}
      </Panel>

      <Panel title={`Findings (${r.findings.length})`} className="mb-5">
        {r.findings.length ? (
          <ul className="-my-2 divide-y divide-line">
            {r.findings.map((f) => {
              const ev = f.evidence as { heading?: string; items?: Array<{ question: string; part: string }>; names?: string[] };
              const heading = ev.heading;
              return (
                <li key={f.fingerprint} className="py-3 text-[13px]">
                  <p className="flex flex-wrap items-center gap-2"><SeverityBadge severity={f.severity} /> <span className="font-medium">{f.title}</span> <span className="font-mono text-[11px] text-muted">{f.checkId}</span></p>
                  <p className="mt-1 break-all font-mono text-[12px]">{f.affectedUrls.slice(0, 5).map((u) => shortUrl(u, origin)).join(", ")}{f.affectedUrls.length > 5 ? ` and ${f.affectedUrls.length - 5} more` : ""}</p>
                  {heading && <p className="mt-1 text-[12px]">Heading: {heading}</p>}
                  {ev.items && <p className="mt-1 text-[12px]">Not found on the page: {ev.items.map((i) => `${i.question} (${i.part === "question" ? "question" : "answer"})`).join("; ")}</p>}
                  {ev.names && <p className="mt-1 text-[12px]">Names: {ev.names.join(", ")}</p>}
                  <p className="mt-1 text-[12px] text-muted">{f.remediation}</p>
                  {heading && canDraft && <p className="mt-1 text-[12px]"><Link className="text-accent hover:underline" href={draftHref(f.affectedUrls[0]!, heading)}>Draft an answer with AI</Link> <span className="text-muted">(creates a draft for review; needs an AI connection)</span></p>}
                </li>
              );
            })}
          </ul>
        ) : <p className="text-[13px] text-muted">No answer-readiness problems found.</p>}
      </Panel>

      {withQuestions.length ? (
        <div className="table-wrap">
          <table className="data">
            <caption className="sr-only">Pages with question headings or FAQ markup</caption>
            <thead><tr><th>Page</th><th>Status</th><th>Question headings</th><th>FAQ items visible</th><th>HowTo steps</th></tr></thead>
            <tbody>
              {withQuestions.map((p) => (
                <tr key={p.url}>
                  <td className="min-w-[180px] max-w-[360px] break-all font-mono text-[12px]">{shortUrl(p.url, origin)}</td>
                  <td>{STATUS[p.status]}</td>
                  <td className="min-w-[220px] text-[12px]">{p.questions.length ? <ul>{p.questions.map((q) => <li key={q.text}>{q.text} <span className="text-muted">({STATE[q.state]}{q.answer ? `, ${q.answerWords} words` : ""})</span></li>)}</ul> : "none"}</td>
                  <td className="tabular-nums">{p.faqItems ? `${p.faqVisible} of ${p.faqItems}` : "none"}</td>
                  <td className="tabular-nums">{p.howToSteps || "none"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="No question headings or FAQ markup found">Pages that answer questions under question-style headings (What, How, Why, or ending in a question mark) are listed here.</Empty>}
    </>
  );
}
