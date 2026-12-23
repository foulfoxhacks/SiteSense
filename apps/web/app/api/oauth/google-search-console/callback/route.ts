/**
 * Google's redirect back after the Search Console consent screen. Browser-session authenticated (the
 * session cookie is SameSite=Lax, so it comes along on this top-level redirect). The `state` value is
 * single use and bound to the person and workspace that started the sign-in; the code is exchanged
 * with the PKCE verifier. Results are reported with fixed codes, never by echoing request values.
 */
import { NextResponse } from "next/server";
import { connectProvider } from "@sitesense/integrations";
import { getSession } from "@/lib/auth";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  // A relative Location keeps the browser on the host it used (req.url may name the bind address instead).
  const to = (path: string) => new NextResponse(null, { status: 303, headers: { location: path, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  const done = (result: string) => to(`/app/settings/search-console?result=${result}`);

  const s = await getSession();
  if (!s) return to("/login");
  if (!s.can("integration.manage")) return done("denied");
  if (url.searchParams.get("error")) return done(url.searchParams.get("error") === "access_denied" ? "cancelled" : "google-error");
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) return done("no-secret-key");
  try {
    const r = await connectProvider({ db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey }, "google-search-console", {
      code: url.searchParams.get("code") ?? "", state: url.searchParams.get("state") ?? "",
    });
    if (r.ok) return done("connected");
    return done(r.errors.state ? "state" : r.errors.scope ? "scope" : r.errors.refresh ? "no-refresh-token" : "exchange");
  } catch {
    return done("exchange");
  }
}
