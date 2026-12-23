import { CAPABILITIES, type CapState } from "@/lib/capabilities";
import { PageHeader } from "@/components/ui";

export const metadata = { title: "Capabilities" };

const LABEL: Record<CapState, { text: string; tone: string; glyph: string }> = {
  working: { text: "Working", tone: "text-ok", glyph: "●" },
  partial: { text: "Partial", tone: "text-medium", glyph: "◐" },
  "not-built": { text: "Not built", tone: "text-muted", glyph: "○" },
};

export default function CapabilitiesPage() {
  const areas = [...new Set(CAPABILITIES.map((c) => c.area))];
  return (
    <>
      <PageHeader title="Capabilities" description="What this build of SiteSense actually does. Modules marked Not built have no pages in the app, so nothing here pretends to work." />
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Area</th><th>Capability</th><th>State</th><th>Details</th></tr></thead>
          <tbody>
            {areas.flatMap((a) => CAPABILITIES.filter((c) => c.area === a).map((c, i) => (
              <tr key={c.name}>
                <td className="text-muted">{i === 0 ? a : ""}</td>
                <td className="font-medium">{c.name}</td>
                <td className={`whitespace-nowrap ${LABEL[c.state].tone}`}><span aria-hidden="true">{LABEL[c.state].glyph} </span>{LABEL[c.state].text}</td>
                <td className="max-w-[70ch] text-[12.5px] text-muted">{c.note}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
    </>
  );
}
