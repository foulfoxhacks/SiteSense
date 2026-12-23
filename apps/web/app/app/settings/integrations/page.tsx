import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { PageHeader } from "@/components/ui";

export const metadata = { title: "Integrations" };

const PROVIDERS: Array<{ group: string; names: string[] }> = [
  { group: "Search data", names: ["Google Search Console", "Bing Webmaster Tools"] },
  { group: "Developer", names: ["GitHub", "GitDrop"] },
  { group: "Social", names: ["Bluesky", "Mastodon", "YouTube", "X", "LinkedIn", "Reddit", "Instagram", "Facebook Pages", "Threads", "TikTok", "Twitch", "Kick"] },
  { group: "Community", names: ["Discord", "Telegram"] },
  { group: "AI providers", names: ["OpenAI", "Anthropic", "Google Gemini", "OpenRouter", "OpenAI-compatible endpoint"] },
];

export default async function IntegrationsPage() {
  const s = await requireSession();
  const connected = await repo.listIntegrations(await db(), s.workspace.id);
  return (
    <>
      <PageHeader title="Integrations" description="No third-party integration adapters ship in this build, so none can be connected yet. Credential storage (AES-256-GCM, never plaintext) and per-workspace integration records exist and are tested, ready for adapters." />
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Group</th><th>Provider</th><th>Status</th></tr></thead>
          <tbody>
            {PROVIDERS.flatMap((g) => g.names.map((n, i) => {
              const c = connected.find((x) => x.provider.toLowerCase() === n.toLowerCase());
              return (
                <tr key={n}>
                  <td className="text-muted">{i === 0 ? g.group : ""}</td>
                  <td>{n}</td>
                  <td className="text-muted">{c ? c.status : "Adapter not built, cannot connect"}</td>
                </tr>
              );
            }))}
          </tbody>
        </table>
      </div>
    </>
  );
}
