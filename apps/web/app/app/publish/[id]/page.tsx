import Link from "next/link";
import { notFound } from "next/navigation";
import * as repo from "@sitesense/database";
import { mastodonSettings, MASTODON_VISIBILITY_LABELS, type MastodonVisibility } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { EditPostForm, ReviewPostForms, SimplePostAction } from "@/components/publish-forms";
import { PageHeader, Panel } from "@/components/ui";
import { STATUS_TEXT } from "@/lib/publish-status";

export const metadata = { title: "Post" };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : "");
const ACTION_TEXT: Record<string, string> = {
  "social.post.create": "created", "social.post.edit": "edited", "social.post.submit": "sent for review", "social.post.approve": "approved", "social.post.reject": "rejected",
  "social.post.cancel": "cancelled", "social.post.published": "published", "social.post.failed": "publishing failed", "social.post.refused": "publishing refused: no valid approval",
};

export default async function PostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const d = await db();
  const p = await repo.getSocialPost(d, s.workspace.id, id);
  if (!p) notFound();
  const [approvals, trail, conns] = await Promise.all([repo.listPostApprovals(d, s.workspace.id, id), repo.postAuditTrail(d, s.workspace.id, id), repo.listIntegrations(d, s.workspace.id, "mastodon")]);
  const conn = conns.find((c) => c.id === p.integrationId);
  const cfg = conn ? mastodonSettings(conn.config) : null;
  const names = new Map<string, string>();
  for (const e of trail) if (e.actorKind === "user" && !names.has(e.actorId)) names.set(e.actorId, (await repo.userDisplayName(d, e.actorId)) ?? "a former member");
  const editable = ["draft", "in_review", "rejected"].includes(p.status) && s.can("project.write");
  const canCancel = ["draft", "in_review", "rejected", "scheduled"].includes(p.status) && (s.can("post.publish") || (p.createdBy === s.user.id && s.can("project.write")));
  return (
    <>
      <PageHeader title="Post" description={`${STATUS_TEXT[p.status]} · ${conn ? `${conn.label}` : "account removed"}`} />
      <p className="mb-4 text-[13px]"><Link href="/app/publish" className="underline">All posts</Link></p>
      <Panel title="Text" className="mb-5">
        <p className="whitespace-pre-wrap break-words text-[14px]">{p.text}</p>
        <p className="mt-2 text-[12px] text-muted">{MASTODON_VISIBILITY_LABELS[p.visibility as MastodonVisibility] ?? p.visibility}{p.language ? `; language ${p.language}` : ""}. Content fingerprint <span className="font-mono">{p.contentHash.slice(0, 12)}</span>.</p>
        {p.reviewNote && <p className="mt-2 text-[13px]">Reviewer's note: {p.reviewNote}</p>}
        {p.publishAt && p.status === "scheduled" && <p className="mt-2 text-[13px]">Scheduled for {fmt(p.publishAt)}.</p>}
        {p.status === "published" && <p className="mt-2 text-[13px]">Published {fmt(p.publishedAt)}{p.externalUrl ? <>: <a href={p.externalUrl} className="break-all underline" rel="noopener noreferrer">{p.externalUrl}</a></> : ""}.</p>}
        {p.error && <p role="alert" className="mt-2 break-words text-[13px] text-critical">{p.error}</p>}
      </Panel>
      {(editable || canCancel) && (
        <Panel title="Change" className="mb-5">
          <div className="space-y-4">
            {editable && cfg && <EditPostForm post={p} limit={cfg.maxCharacters} perUrl={cfg.charactersPerUrl} />}
            <div className="flex flex-wrap gap-4">
              {(p.status === "draft" || p.status === "rejected") && s.can("project.write") && <SimplePostAction id={p.id} kind="submit" />}
              {canCancel && <SimplePostAction id={p.id} kind="cancel" />}
            </div>
          </div>
        </Panel>
      )}
      {p.status === "in_review" && (
        <Panel title="Review" className="mb-5">
          {s.can("post.publish") ? <>{p.createdBy === s.user.id && <p className="mb-3 text-[13px]">You wrote this post; your approval is recorded as a self-approval.</p>}<ReviewPostForms id={p.id} contentHash={p.contentHash} /></> : <p className="text-[13px] text-muted">An owner or admin has to approve or reject this post.</p>}
        </Panel>
      )}
      <Panel title="Approvals" className="mb-5">
        {approvals.length ? <ul className="space-y-1 text-[13px]">{approvals.map((a) => <li key={a.id}>{a.approverName} ({a.role}) approved fingerprint <span className="font-mono">{a.contentHash.slice(0, 12)}</span> on {fmt(a.createdAt)} for {fmt(a.publishAt)}{a.contentHash !== p.contentHash ? " (for earlier text)" : ""}</li>)}</ul> : <p className="text-[13px] text-muted">No approvals. Nothing can be published without one.</p>}
      </Panel>
      <Panel title="History">
        <ol className="space-y-1 text-[13px]">{trail.map((e) => <li key={e.id}>{fmt(e.createdAt)}: {ACTION_TEXT[e.action] ?? e.action} by {e.actorKind === "user" ? names.get(e.actorId) : "the publish job"}</li>)}</ol>
      </Panel>
    </>
  );
}
