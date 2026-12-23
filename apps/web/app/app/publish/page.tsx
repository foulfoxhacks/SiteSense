import Link from "next/link";
import * as repo from "@sitesense/database";
import { mastodonSettings } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { STATUS_TEXT } from "@/lib/publish-status";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { ComposePostForm, ConnectMastodonForm } from "@/components/publish-forms";
import { buttonClass, PageHeader, Panel, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction } from "../actions";
import { removeMastodonAction, toggleMastodonAction } from "./actions";

export const metadata = { title: "PublishPilot" };
export const dynamic = "force-dynamic";


export default async function PublishPage() {
  const s = await requireSession();
  const d = await db();
  const [posts, conns, health, budgets] = await Promise.all([
    repo.listSocialPosts(d, s.workspace.id), repo.listIntegrations(d, s.workspace.id, "mastodon"), repo.listIntegrationHealth(d, s.workspace.id, "mastodon"), repo.budgetsFor(d, s.workspace.id),
  ]);
  const active = conns.filter((c) => c.status !== "revoked");
  const usable = active.filter((c) => c.status === "connected").map((c) => ({ id: c.id, label: c.label, ...mastodonSettings(c.config) }));
  const budget = budgets.find((b) => b.kind === "publish_posts");
  const queue = posts.filter((p) => p.status === "in_review");
  const manage = s.can("integration.manage");
  return (
    <>
      <PageHeader title="PublishPilot" description="Social posts, published only after an owner or admin approves the exact text. Approved posts are published by a scheduled job, which checks the approval again; every step is in the audit log. Mastodon is built and tested against a local copy of its documented API; it is blocked on credentials and has not posted to a real instance." />
      <p className="mb-4 text-[13px]">Publish budget: {budget ? `${budget.used} of ${budget.limit} posts used` : "not set"}{budget && budget.limit === 0 ? ". It is 0, so nothing can be published until an admin raises publish_posts under Policies." : "."}</p>
      {s.can("post.publish") && queue.length > 0 && <p role="status" className="mb-4 rounded border border-line bg-raised px-3 py-2 text-[13px]">{queue.length} {queue.length === 1 ? "post is" : "posts are"} waiting for your approval.</p>}
      <Panel title="Posts" className="mb-5">
        {posts.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Post</th><th>Status</th><th>Publish time</th><th>Updated</th></tr></thead>
            <tbody>{posts.map((p) => (
              <tr key={p.id}>
                <td className="max-w-[420px]"><Link href={`/app/publish/${p.id}`} className="break-words underline">{p.text.length > 120 ? `${p.text.slice(0, 120)}…` : p.text}</Link></td>
                <td>{STATUS_TEXT[p.status]}</td>
                <td className="whitespace-nowrap">{p.publishedAt ? p.publishedAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : p.publishAt ? p.publishAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "not set"}</td>
                <td className="whitespace-nowrap">{ago(p.updatedAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No posts yet.</p>}
      </Panel>
      {s.can("project.write") && (
        <Panel title="New post" className="mb-5">
          {usable.length ? <ComposePostForm connections={usable.map((c) => ({ id: c.id, label: c.label, maxCharacters: c.maxCharacters, charactersPerUrl: c.charactersPerUrl }))} /> : <p className="text-[13px] text-muted">Connect a Mastodon account first{manage ? " (below)" : "; an owner or admin can do that"}.</p>}
        </Panel>
      )}
      <Panel title="Mastodon accounts" className="mb-5">
        {active.length ? (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Account</th><th>Status</th><th>Last check</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{active.map((c) => {
              const cfg = mastodonSettings(c.config);
              const h = health.find((x) => x.connectionId === c.id);
              const on = c.status === "connected";
              return (
                <tr key={c.id}>
                  <td><span className="break-all">{c.label}</span><span className="block break-all text-[12px] text-muted">@{cfg.acct} on {cfg.instance}; {cfg.maxCharacters} characters per post</span></td>
                  <td>{on ? <span className="text-ok">on</span> : c.status === "error" ? <span className="text-critical">failing</span> : <span className="text-critical">off</span>}
                    {c.lastError && <span className="block break-words text-[12px] text-muted">{c.lastError}</span>}</td>
                  <td>{h ? <><StatusText status={h.state} /><span className="block text-[12px] text-muted">{h.detail}</span><span className="block text-[12px] text-muted">{ago(h.checkedAt)}</span></> : <span className="text-muted">not checked yet</span>}</td>
                  <td>{manage && <div className="flex flex-wrap justify-end gap-2">
                    <form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value="mastodon" /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check connection</button></form>
                    <form action={toggleMastodonAction}><input type="hidden" name="connectionId" value={c.id} /><input type="hidden" name="enable" value={on ? "0" : "1"} /><button className={buttonClass.secondary} type="submit">{on ? "Turn off" : "Turn on"}</button></form>
                    <form action={removeMastodonAction}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>
                  </div>}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No Mastodon account. Removing one erases its token from SiteSense; revoke the application on the instance too.</p>}
        {manage && <div className="mt-4 border-t border-line pt-4"><ConnectMastodonForm /></div>}
      </Panel>
    </>
  );
}
