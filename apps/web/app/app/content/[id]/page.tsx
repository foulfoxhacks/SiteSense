import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { DRAFT_KINDS, draftProvenance, parseMetaDraft } from "@sitesense/content";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { EditDraftForm, ReviewDraftForm } from "@/components/content-forms";
import { PageHeader, Panel } from "@/components/ui";

export const metadata = { title: "Content draft" };

export default async function DraftPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  const draft = /^[0-9a-f-]{36}$/i.test(id) ? await repo.getContentDraft(d, s.workspace.id, id) : null;
  if (!draft) notFound();
  const [editor, reviewer] = await Promise.all([
    draft.editedBy ? repo.userDisplayName(d, draft.editedBy) : null,
    draft.reviewedBy ? repo.userDisplayName(d, draft.reviewedBy) : null,
  ]);
  const meta = draft.kind === "meta" ? parseMetaDraft(draft.body) : null;
  const canWrite = s.can("project.write");
  const status = draft.status === "draft" ? "Awaiting review" : draft.status === "approved" ? "Approved" : "Discarded";
  return (
    <>
      <PageHeader title={DRAFT_KINDS[draft.kind].label} crumbs={[{ href: "/app/content", label: "Content drafts" }]}
        description={<span className="break-all">For {draft.pageUrl}</span>} />
      <p className="mb-4 rounded border border-line bg-raised px-3 py-2 text-[13px]"><span className="font-medium">AI-generated draft.</span> {draftProvenance(draft)}.</p>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-5">
          <Panel title="Draft">
            <EditDraftForm id={draft.id} body={draft.body} locked={!canWrite || draft.status === "discarded"} />
            {meta && (
              <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
                <dt className="text-muted">Title length</dt><dd className={meta.titleLength > 60 || !meta.title ? "text-medium" : ""}>{meta.title ? `${meta.titleLength} characters` : "no line starting with Title:"}{meta.titleLength > 60 ? " (over 60, may be cut off)" : ""}</dd>
                <dt className="text-muted">Description length</dt><dd className={meta.descriptionLength > 155 || !meta.description ? "text-medium" : ""}>{meta.description ? `${meta.descriptionLength} characters` : "no line starting with Description:"}{meta.descriptionLength > 155 ? " (over 155, may be cut off)" : ""}</dd>
              </dl>
            )}
            {draft.body !== draft.generatedBody && (
              <details className="mt-3 text-[13px]"><summary className="cursor-pointer text-muted">Text as generated</summary>
                <pre className="mt-2 whitespace-pre-wrap break-words rounded bg-canvas p-2 font-mono text-[12px]">{draft.generatedBody}</pre></details>
            )}
          </Panel>
        </div>
        <div className="space-y-5">
          <Panel title="Review">
            <p className="mb-3 text-[13px]"><span className="font-medium">{status}</span>{draft.reviewedAt ? ` by ${reviewer ?? "a former member"}, ${ago(draft.reviewedAt)}` : ""}{draft.reviewNote ? `: ${draft.reviewNote}` : ""}</p>
            {draft.editedAt && <p className="mb-3 text-[12px] text-muted">Edited by {editor ?? "a former member"}, {ago(draft.editedAt)}.</p>}
            {draft.status === "draft" && canWrite ? <ReviewDraftForm id={draft.id} /> : !canWrite ? <p className="text-[12px] text-muted">Your role ({s.role}) cannot review drafts.</p> : null}
          </Panel>
          <Panel title="Sources">
            <ul className="space-y-1 text-[12px]">
              {draft.sources.urls.map((u) => <li key={u} className="break-all font-mono">{u}</li>)}
              {draft.sources.checks.map((c) => <li key={c}>Audit finding <span className="font-mono">{c}</span></li>)}
              {draft.sources.crawledAt && <li>Crawl of {draft.sources.crawledAt.slice(0, 10)}</li>}
              {draft.sources.focus && <li>Focus: {draft.sources.focus}</li>}
              {draft.sources.note && <li className="text-medium">{draft.sources.note}</li>}
            </ul>
          </Panel>
        </div>
      </div>
    </>
  );
}
