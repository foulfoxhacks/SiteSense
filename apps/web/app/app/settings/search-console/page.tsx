import * as repo from "@sitesense/database";
import { GSC_CALLBACK_PATH, GSC_PROVIDER, GSC_SCOPE, listSearchConsoleSites, readablePermission, searchConsoleAccessToken, searchConsoleSettings, searchConsoleSetup } from "@sitesense/integrations";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { ago } from "@/lib/format";
import { SearchConsolePropertyForm } from "@/components/forms";
import { buttonClass, Denied, inputClass, labelClass, PageHeader, Panel, StatusText } from "@/components/ui";
import { checkIntegrationHealthAction, removeSearchConsoleAction, startSearchConsoleAction, syncSearchConsoleNow } from "../../actions";

export const metadata = { title: "Search Console" };
export const dynamic = "force-dynamic";

const RESULTS: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Connected to Google. Now choose which Search Console property to read." },
  cancelled: { ok: false, text: "You cancelled on Google's consent screen. Nothing was connected." },
  "google-error": { ok: false, text: "Google reported an error and sent no authorization. Nothing was connected." },
  state: { ok: false, text: "That sign-in link expired or was already used, or it was started by someone else or in another workspace. Start connecting again." },
  scope: { ok: false, text: "Search Console access was not granted. Connect again and allow access to Search Console data." },
  "no-refresh-token": { ok: false, text: "Google returned no refresh token, so SiteSense could not sync without you. Remove SiteSense at myaccount.google.com/permissions, then connect again." },
  exchange: { ok: false, text: "Google did not accept the authorization. Check the OAuth client ID, secret and redirect URI, then connect again." },
  denied: { ok: false, text: "Only owners and admins can connect Search Console." },
  "no-secret-key": { ok: false, text: "SITESENSE_SECRET_KEY is not set on the server, so the authorization cannot be stored. Run sitesense doctor." },
};

export default async function SearchConsolePage({ searchParams }: { searchParams: Promise<{ result?: string }> }) {
  const s = await requireSession();
  if (!s.can("integration.manage")) return (<><PageHeader title="Search Console" /><Denied permission="integration.manage" /></>);
  const d = await db();
  const setup = searchConsoleSetup();
  const result = RESULTS[(await searchParams).result ?? ""];
  const secretKey = process.env.SITESENSE_SECRET_KEY ?? "";
  const ctx = { db: d, workspaceId: s.workspace.id, actorId: s.user.id, secretKey };
  const [all, websites, health, syncs] = await Promise.all([
    repo.listIntegrations(d, s.workspace.id, GSC_PROVIDER),
    repo.listWebsites(d, s.workspace.id),
    repo.listIntegrationHealth(d, s.workspace.id, GSC_PROVIDER),
    repo.listGscSyncs(d, s.workspace.id, undefined, 10),
  ]);
  const conns = await Promise.all(all.filter((c) => c.status !== "revoked").map(async (c) => {
    const cfg = searchConsoleSettings(c.config);
    // Without a chosen property, ask Google which properties this account can see.
    let sites: Array<{ siteUrl: string; permissionLevel: string; readable: boolean }> | null = null;
    let sitesError: string | null = null;
    if (!cfg.siteUrl && c.status === "connected" && setup.client) {
      try {
        sites = (await listSearchConsoleSites(await searchConsoleAccessToken(ctx, c.id))).map((x) => ({ ...x, readable: readablePermission(x.permissionLevel) }));
      } catch (e) {
        sitesError = (e as Error).message;
      }
    }
    return { c, cfg, sites, sitesError, h: health.find((x) => x.connectionId === c.id) };
  }));
  const site = (id: string | null) => websites.find((w) => w.id === id)?.url ?? "no website chosen";

  return (
    <>
      <PageHeader title="Search Console" description={<>SiteSense reads clicks, impressions, CTR and average position per page, query and day from Google Search Console, with read-only access ({GSC_SCOPE.replace("https://www.googleapis.com/auth/", "")}). The authorization is encrypted and can be removed at any time. This integration is built and tested against a local copy of Google&apos;s documented API; it has not been checked against Google itself yet.</>} />
      {result && <p role={result.ok ? "status" : "alert"} className={`mb-4 text-[13px] ${result.ok ? "text-ok" : "text-critical"}`}>{result.text}</p>}

      {setup.missing.length ? (
        <Panel title="Built, needs a Google OAuth client to connect" className="mb-5">
          <p className="mb-2 text-[13px]">Nobody can connect Search Console on this server yet. An administrator of the server has to create a Google OAuth client and give it to SiteSense:</p>
          <ol className="mb-2 list-decimal space-y-1 pl-5 text-[13px]">
            <li>In the Google Cloud console, create a project, enable the Google Search Console API, configure the OAuth consent screen, and create an OAuth client ID of type &ldquo;Web application&rdquo;.</li>
            <li>Add this authorized redirect URI: <code className="break-all font-mono text-[12px]">{setup.redirectUri ?? `<SITESENSE_PUBLIC_URL>${GSC_CALLBACK_PATH}`}</code></li>
            <li>Set these environment variables and restart SiteSense: <code className="font-mono text-[12px]">{setup.missing.join(", ")}</code>.</li>
          </ol>
          <p className="text-[12.5px] text-muted">See docs/search-console.md. SiteSense never creates Google projects or clients itself.</p>
        </Panel>
      ) : (
        <Panel title="Connect a Google account" className="mb-5">
          <form action={startSearchConsoleAction} className="flex flex-wrap items-end gap-3">
            {websites.length > 0 && (
              <div className="min-w-0 flex-1"><label htmlFor="gsc-start-web" className={labelClass}>For website (you can change it later)</label>
                <select id="gsc-start-web" name="websiteId" className={inputClass}>{websites.map((w) => <option key={w.id} value={w.id}>{w.url}</option>)}</select>
              </div>
            )}
            <button className={buttonClass.primary} type="submit">Connect with Google</button>
          </form>
          <p className="mt-2 text-[12.5px] text-muted">You will sign in on Google&apos;s page and allow read-only access. SiteSense never sees your Google password.</p>
        </Panel>
      )}

      <Panel title="Connections" className="mb-5">
        {conns.length ? (
          <ul className="space-y-4">
            {conns.map(({ c, cfg, sites, sitesError, h }) => (
              <li key={c.id} className="border-b border-line pb-4 last:border-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-all font-medium">{c.label}</p>
                    <p className="text-[12.5px] text-muted">{cfg.siteUrl ? <>Property <span className="break-all font-mono">{cfg.siteUrl}</span> ({cfg.permissionLevel}), data for <span className="break-all font-mono">{site(cfg.websiteId)}</span></> : "No property chosen yet"}</p>
                    <p className="text-[12.5px]"><StatusText status={c.status === "connected" ? "active" : c.status} />{c.lastSuccessAt && <span className="text-muted"> · last successful use {ago(c.lastSuccessAt)}</span>}</p>
                    {c.lastError && <p className="text-[12.5px] text-critical">{c.lastError}</p>}
                    {h && <p className="text-[12.5px]"><StatusText status={h.state} /> <span className="text-muted">{h.detail} ({ago(h.checkedAt)})</span></p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {cfg.siteUrl && c.status === "connected" && <form action={syncSearchConsoleNow}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.primary} type="submit">Sync now</button></form>}
                    <form action={checkIntegrationHealthAction}><input type="hidden" name="provider" value={GSC_PROVIDER} /><input type="hidden" name="connectionId" value={c.id} /><button className={`${buttonClass.secondary} whitespace-nowrap`} type="submit">Check now</button></form>
                    <form action={removeSearchConsoleAction}><input type="hidden" name="connectionId" value={c.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>
                  </div>
                </div>
                {!cfg.siteUrl && c.status === "connected" && (
                  <div className="mt-3">
                    {sitesError ? <p role="alert" className="text-[13px] text-critical">Could not list properties: {sitesError}</p>
                      : sites && sites.length && websites.length ? <SearchConsolePropertyForm connectionId={c.id} sites={sites} websites={websites.map((w) => ({ id: w.id, url: w.url }))} current={{ siteUrl: cfg.siteUrl, websiteId: cfg.websiteId }} />
                      : sites && !sites.length ? <p className="text-[13px] text-muted">Google lists no Search Console properties for this account. Verify your site in Search Console, then reload this page.</p>
                      : !websites.length ? <p className="text-[13px] text-muted">Connect a website first, so the data has somewhere to go.</p> : null}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">No Search Console connections. Until one is connected and synced, keyword and ranking data appears nowhere in SiteSense.</p>}
      </Panel>

      <Panel title="Recent syncs">
        {syncs.length ? (
          <div className="table-wrap"><table className="data">
            <caption className="sr-only">Recent Search Console syncs</caption>
            <thead><tr><th>Property</th><th>Dates</th><th>Status</th><th>Rows</th><th>Requests</th><th>Started</th></tr></thead>
            <tbody>{syncs.map((x) => (
              <tr key={x.id}>
                <td className="break-all font-mono text-[12px]">{x.siteUrl}</td>
                <td className="whitespace-nowrap text-[12.5px]">{x.startDate} to {x.endDate}</td>
                <td><StatusText status={x.status} />{x.error && <span className="block text-[12px] text-critical">{x.error}</span>}</td>
                <td className="tabular-nums">{x.rows.toLocaleString()}</td>
                <td className="tabular-nums">{x.requests}</td>
                <td className="text-muted">{ago(x.startedAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <p className="text-[13px] text-muted">No syncs yet.</p>}
      </Panel>
    </>
  );
}
