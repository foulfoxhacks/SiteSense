import Link from "next/link";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { buttonClass, Empty, PageHeader, SeverityBadge } from "@/components/ui";
import { markNotificationsReadAction } from "../actions";

export const metadata = { title: "Notifications" };

export default async function NotificationsPage() {
  const s = await requireSession();
  const notes = await repo.listNotifications(await db(), s.workspace.id, 100);
  return (
    <>
      <PageHeader title="Notifications" description="In-app notifications for approvals and action results. Email, Discord, Telegram and webhook delivery are not implemented yet."
        actions={notes.some((n) => !n.readAt) && <form action={markNotificationsReadAction}><button className={buttonClass.secondary} type="submit">Mark all read</button></form>} />
      {notes.length ? (
        <ul className="divide-y divide-line rounded-md border border-line bg-surface">
          {notes.map((n) => (
            <li key={n.id} className={`flex items-start gap-3 px-4 py-2.5 ${n.readAt ? "" : "shadow-[inset_2px_0_0_var(--accent)]"}`}>
              <SeverityBadge severity={n.severity} />
              <div className="min-w-0 flex-1">
                {n.link ? <Link href={n.link} className="font-medium hover:underline">{n.title}</Link> : <span className="font-medium">{n.title}</span>}
                {n.body && <p className="text-[12.5px] text-muted">{n.body}</p>}
              </div>
              <span className="shrink-0 text-[12px] text-muted">{ago(n.createdAt)}{!n.readAt && <span className="sr-only"> (unread)</span>}</span>
            </li>
          ))}
        </ul>
      ) : <Empty title="No notifications" />}
    </>
  );
}
