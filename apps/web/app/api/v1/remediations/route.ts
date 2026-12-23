import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { proposeRemediation, RemediationError } from "@sitesense/autopilot";
import { db } from "@/lib/db";
import { apiError, authorize, enumParam, isUuid } from "@/lib/api";

const STATUSES = ["awaiting_approval", "denied", "rejected", "approved", "applying", "verifying", "applied", "rolling_back", "rolled_back", "failed", "cancelled"] as const;
const MAX_BODY = 256 * 1024;
const view = ({ snapshot: _s, ...r }: repo.Remediation) => r;

export async function GET(req: Request) {
  const ctx = await authorize(req, "audit.read");
  if (ctx instanceof NextResponse) return ctx;
  const sp = new URL(req.url).searchParams;
  const websiteId = sp.get("websiteId") || undefined;
  if (websiteId && !isUuid(websiteId)) return apiError(400, "invalid_parameter", "websiteId must be a UUID");
  const status = enumParam(sp, "status", STATUSES);
  if (status.error) return status.error;
  const rows = await repo.listRemediations(await db(), ctx.workspaceId, { websiteId, statuses: status.value ? [status.value] : undefined });
  return NextResponse.json({ data: rows.map(view) });
}

/** Proposes a change. It is planned and stored; it is applied only after a person approves it (API keys cannot approve). */
export async function POST(req: Request) {
  const ctx = await authorize(req, "project.write");
  if (ctx instanceof NextResponse) return ctx;
  const text = await req.text();
  if (text.length > MAX_BODY) return apiError(413, "too_large", "Request body is larger than 256 KB");
  let body: { websiteId?: unknown; ops?: unknown; findings?: unknown; title?: unknown };
  try { body = JSON.parse(text); } catch { return apiError(400, "invalid_json", "Body must be JSON"); }
  if (typeof body.websiteId !== "string" || !isUuid(body.websiteId)) return apiError(400, "invalid_parameter", "websiteId must be a UUID");
  try {
    const r = await proposeRemediation(await db(), ctx.workspaceId, ctx.principal, {
      websiteId: body.websiteId, ops: body.ops, title: typeof body.title === "string" ? body.title : undefined,
      findings: Array.isArray(body.findings) ? body.findings.filter((f): f is string => typeof f === "string") : undefined,
    }, { secretKey: process.env.SITESENSE_SECRET_KEY ?? "" });
    return NextResponse.json({ data: view(r.remediation), existing: r.existing }, { status: r.existing ? 200 : 201 });
  } catch (e) {
    if (e instanceof RemediationError) return apiError(e.code === "forbidden" ? 403 : e.code === "not-found" ? 404 : e.code === "conflict" ? 409 : 400, e.code, e.message);
    throw e;
  }
}
