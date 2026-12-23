"use client";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { NAV } from "./nav";

export interface PaletteEntry { label: string; href: string; group: string; }

/** Ctrl/Cmd+K: jump to any page or connected website. Fully keyboard operable. */
export function CommandPalette({ extra }: { extra: PaletteEntry[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const all = useMemo<PaletteEntry[]>(() => [...NAV.flatMap((g) => g.items.map((i) => ({ ...i, group: g.label }))), ...extra], [extra]);
  const results = all.filter((e) => `${e.group} ${e.label}`.toLowerCase().includes(q.toLowerCase())).slice(0, 12);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (open) { setQ(""); setSel(0); setTimeout(() => input.current?.focus(), 0); }
  }, [open]);

  const go = (e?: PaletteEntry) => {
    if (!e) return;
    setOpen(false);
    router.push(e.href);
  };

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="hidden h-8 w-64 items-center justify-between rounded border border-line bg-canvas px-2.5 text-[13px] text-muted hover:border-line-strong sm:flex">
        <span>Go to page or website</span>
        <kbd className="rounded border border-line px-1 font-mono text-[11px]">Ctrl K</kbd>
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-4 pt-[12vh]" onMouseDown={() => setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-label="Command palette" className="w-full max-w-lg overflow-hidden rounded-md border border-line-strong bg-surface shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
            <input
              ref={input}
              value={q}
              onChange={(e) => { setQ(e.target.value); setSel(0); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") setOpen(false);
                if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(s + 1, results.length - 1)); }
                if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
                if (e.key === "Enter") go(results[sel]);
              }}
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-results"
              aria-activedescendant={results[sel] ? `pr-${sel}` : undefined}
              placeholder="Type a page or website"
              className="h-11 w-full border-b border-line bg-transparent px-4 text-[14px] focus:outline-none"
            />
            <ul id="palette-results" role="listbox" className="max-h-80 overflow-y-auto py-1">
              {results.map((r, i) => (
                <li key={r.href + r.label} id={`pr-${i}`} role="option" aria-selected={i === sel}
                  onMouseEnter={() => setSel(i)} onClick={() => go(r)}
                  className={`flex cursor-pointer justify-between px-4 py-2 text-[13px] ${i === sel ? "bg-raised" : ""}`}>
                  <span>{r.label}</span><span className="text-muted">{r.group}</span>
                </li>
              ))}
              {!results.length && <li className="px-4 py-3 text-[13px] text-muted">No pages match “{q}”.</li>}
            </ul>
          </div>
        </div>
      )}
    </>
  );
}
