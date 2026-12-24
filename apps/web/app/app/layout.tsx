import Link from "next/link";
import { headers } from "next/headers";
import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { readRecoveryStatus } from "@/lib/recovery";
import { Sidebar } from "@/components/sidebar";
import { CommandPalette } from "@/components/command-palette";
import { WorkspaceSelect } from "@/components/workspace-select";
import { logout, switchWorkspace, toggleTheme } from "./actions";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const s = await requireSession();
  const d = await db();
  const [websites, notes] = await Promise.all([repo.listWebsites(d, s.workspace.id), repo.listNotifications(d, s.workspace.id, 50)]);
  const unread = notes.filter((n) => !n.readAt).length;
  const rec = readRecoveryStatus();
  const recFresh = rec && Date.now() - Date.parse(rec.updatedAt) < 120_000;
  const health = !rec ? { label: "Supervisor not running", tone: "text-muted", glyph: "○" } : !recFresh ? { label: "Supervisor silent", tone: "text-medium", glyph: "■" } : rec.openIncidents.length ? { label: `${rec.openIncidents.length} open incident${rec.openIncidents.length > 1 ? "s" : ""}`, tone: "text-critical", glyph: "◆" } : { label: "All systems healthy", tone: "text-ok", glyph: "●" };
  const path = (await headers()).get("x-pathname") ?? "/app";
  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded focus:bg-accent focus:px-3 focus:py-1.5 focus:text-accent-ink">Skip to content</a>
      <Sidebar />
      <div className="lg:pl-[232px]">
        <header className="sticky top-0 z-10 flex h-12 min-w-0 items-center gap-2 border-b border-line bg-canvas/95 pl-[72px] pr-2 backdrop-blur sm:gap-3 sm:pr-4 lg:pl-4">
          <form action={switchWorkspace} className="flex items-center">
            <WorkspaceSelect current={s.workspace.id} workspaces={s.workspaces} />
            <noscript><button className="ml-1 h-8 rounded px-1.5 text-[12px] text-muted hover:text-fg" type="submit">Switch</button></noscript>
          </form>
          <CommandPalette extra={websites.map((w) => ({ label: w.url, href: `/app/websites/${w.id}`, group: "Website" }))} />
          <div className="ml-auto flex min-w-0 items-center gap-1">
            <Link href="/app/operations" className={`hidden items-center gap-1.5 rounded px-2 py-1 text-[12px] hover:bg-raised md:flex ${health.tone}`}>
              <span aria-hidden="true" className="text-[9px]">{health.glyph}</span>{health.label}
            </Link>
            <Link href="/app/notifications" className="rounded px-2 py-1 text-[12px] text-muted hover:bg-raised hover:text-fg">
              <span className="hidden sm:inline">Notifications</span><span className="sm:hidden" aria-hidden="true">Inbox</span>{unread > 0 && <span className="ml-1 rounded bg-accent px-1.5 text-[11px] font-semibold text-accent-ink">{unread}</span>}
            </Link>
            <details className="relative">
              <summary className="max-w-[96px] cursor-pointer list-none truncate rounded px-2 py-1 text-[12px] text-muted hover:bg-raised hover:text-fg sm:max-w-[160px]"><span className="hidden sm:inline">{s.user.name}</span><span className="sm:hidden">Account</span></summary>
              <div className="absolute right-0 mt-1 w-56 rounded-md border border-line-strong bg-surface p-2 text-[13px] shadow-xl">
                <p className="truncate px-2 py-1">{s.user.email}</p>
                <p className="px-2 pb-2 text-[12px] text-muted">Role: {s.role}</p>
                <Link href="/app/account" className="block rounded px-2 py-1.5 hover:bg-raised">Account security</Link>
                <form action={toggleTheme}><input type="hidden" name="back" value={path} /><button className="w-full rounded px-2 py-1.5 text-left hover:bg-raised" type="submit">Switch to light or dark theme</button></form>
                <form action={logout}><button className="w-full rounded px-2 py-1.5 text-left hover:bg-raised" type="submit">Sign out</button></form>
              </div>
            </details>
          </div>
        </header>
        <main id="main" className="mx-auto max-w-[1400px] px-4 py-5 md:px-6">{children}</main>
      </div>
    </div>
  );
}
