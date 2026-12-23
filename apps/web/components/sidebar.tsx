"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { NAV } from "./nav";

export function Sidebar() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);
  const active = (href: string) => (href === "/app" ? path === "/app" : path === href || path.startsWith(href + "/"));
  // Longest-prefix match so /app/automation/policies doesn't also light up /app/automation.
  const best = NAV.flatMap((g) => g.items).filter((i) => active(i.href)).sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls="sidebar" className="fixed left-3 top-2.5 z-40 rounded border border-line bg-surface px-2 py-1 text-[13px] lg:hidden">
        {open ? "Close" : "Menu"}
      </button>
      <aside id="sidebar" className={`${open ? "translate-x-0" : "-translate-x-full"} fixed inset-y-0 left-0 z-30 w-[232px] overflow-y-auto border-r border-line bg-surface transition-transform lg:translate-x-0`}>
        <Link href="/app" className="flex h-12 items-center gap-2 border-b border-line px-4">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><path d="M9 1.5 16 5.5v7L9 16.5 2 12.5v-7z" fill="none" stroke="var(--accent)" strokeWidth="1.6" /><circle cx="9" cy="9" r="2.2" fill="var(--accent)" /></svg>
          <span className="font-semibold tracking-[-0.01em]">SiteSense</span>
        </Link>
        <nav aria-label="Primary" className="px-2 py-3">
          {NAV.map((g) => (
            <div key={g.label} className="mb-4">
              <p className="px-2 pb-1 text-[11.5px] font-medium text-muted">{g.label}</p>
              <ul>
                {g.items.map((i) => (
                  <li key={i.href}>
                    <Link href={i.href} aria-current={best === i.href ? "page" : undefined}
                      className={`block rounded px-2 py-1.5 text-[13px] ${best === i.href ? "bg-raised font-medium text-fg shadow-[inset_2px_0_0_var(--accent)]" : "text-muted hover:bg-raised hover:text-fg"}`}>
                      {i.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </aside>
      {open && <div className="fixed inset-0 z-20 bg-black/40 lg:hidden" onClick={() => setOpen(false)} aria-hidden="true" />}
    </>
  );
}
