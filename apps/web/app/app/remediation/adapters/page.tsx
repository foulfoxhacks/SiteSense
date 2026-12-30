import Link from "next/link";
import { adapterCapabilityMatrix, CAPABILITY_LABELS, PATCH_KINDS, PATCH_LABELS, type CapabilityLevel } from "@sitesense/adapters";
import { requireSession } from "@/lib/auth";
import { PageHeader } from "@/components/ui";

export const metadata = { title: "What each adapter can change" };
export const dynamic = "force-dynamic";

// Glyph and text together: the level never depends on colour alone.
const LEVEL: Record<CapabilityLevel, { glyph: string; tone: string }> = {
  supported: { glyph: "●", tone: "text-ok" },
  partial: { glyph: "◐", tone: "text-medium" },
  unsupported: { glyph: "○", tone: "text-muted" },
};

export default async function AdapterCapabilitiesPage() {
  await requireSession();
  const rows = adapterCapabilityMatrix();
  return (
    <>
      <PageHeader
        title="What each adapter can change"
        crumbs={[{ href: "/app/remediation", label: "Remediation" }]}
        description="For every way a website can be connected, which typed changes SiteSense can make. Partial means it works only in the project layouts described; anything else is refused with that reason before a plan is made. Also available at GET /api/v1/adapters."
      />
      <p className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-[13px]" aria-label="Legend">
        {(Object.keys(LEVEL) as CapabilityLevel[]).map((l) => <span key={l} className={LEVEL[l].tone}><span aria-hidden="true">{LEVEL[l].glyph} </span>{CAPABILITY_LABELS[l]}</span>)}
      </p>
      <nav aria-label="Adapters" className="mb-5">
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[13px]">
          {rows.map((r) => <li key={r.kind}><a className="underline" href={`#adapter-${r.kind}`}>{r.label}</a></li>)}
        </ul>
      </nav>
      <div className="space-y-5">
        {rows.map((r) => {
          const count = (l: CapabilityLevel) => PATCH_KINDS.filter((k) => r.capabilities[k].level === l).length;
          return (
            <section key={r.kind} id={`adapter-${r.kind}`} aria-labelledby={`adapter-${r.kind}-h`} className="rounded-md border border-line bg-surface">
              <div className="border-b border-line px-4 py-2.5">
                <h2 id={`adapter-${r.kind}-h`} className="break-words text-[13px] font-semibold">{r.label}</h2>
                <p className="text-[12px] text-muted">
                  {r.location === "folder" ? "A project folder on this server (inside the allowed folders)" : "A remote site through its API"}
                  {" · "}{count("supported")} supported, {count("partial")} partial, {count("unsupported")} not supported
                  {!r.declared && " · declared by a plugin without details"}
                </p>
              </div>
              <ul className="divide-y divide-line">
                {PATCH_KINDS.map((k) => {
                  const c = r.capabilities[k];
                  return (
                    <li key={k} className="px-4 py-2 text-[13px]">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <span className="font-medium">{PATCH_LABELS[k]}</span>
                        <span className={`whitespace-nowrap ${LEVEL[c.level].tone}`}><span aria-hidden="true">{LEVEL[c.level].glyph} </span>{CAPABILITY_LABELS[c.level]}</span>
                      </div>
                      <p className="mt-0.5 max-w-[80ch] break-words text-[12.5px] text-muted">{c.note}</p>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      <p className="mt-5 text-[13px] text-muted">SiteSense never builds, runs or deploys a project: changes to framework projects go live with your next build and deploy. See <Link className="underline" href="/app/remediation">Remediation</Link> to connect a website.</p>
    </>
  );
}
