import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { propose } from "@sitesense/autopilot";
import { db } from "@/lib/db";
import { apiError, authorize, isUuid } from "@/lib/api";

/** Requests a crawl. Goes through AutoPilot like any other action; the response says whether it was queued, needs approval, or was refused and why. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await authorize(req, "crawl.run");
  if (ctx instanceof NextResponse) return ctx;
  if (!isUuid(id)) return apiError(400, "invalid_id", "Website id must be a UUID");
  const d = await db();
  const site = await repo.getWebsite(d, ctx.workspaceId, id);
  if (!site) return apiError(404, "not_found", "Website not found");
  const a = await propose(d, { workspaceId: ctx.workspaceId, projectId: site.projectId, operation: "crawl.website", input: { websiteId: id }, trigger: "api", principal: ctx.principal });
  return NextResponse.json({ data: { actionId: a.id, status: a.status, authorization: a.authorization } }, { status: a.status === "cancelled" ? 403 : 202 });
}
