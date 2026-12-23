import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";
import { apiError, authorize, isUuid } from "@/lib/api";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await authorize(req, "audit.read");
  if (ctx instanceof NextResponse) return ctx;
  const { id } = await params;
  if (!isUuid(id)) return apiError(400, "invalid_parameter", "id must be a UUID");
  const d = await db();
  const r = await repo.getRemediation(d, ctx.workspaceId, id);
  if (!r) return apiError(404, "not_found", "Remediation not found");
  const { snapshot: _s, ...rest } = r;
  return NextResponse.json({ data: { ...rest, approvals: await repo.listRemediationApprovals(d, ctx.workspaceId, id) } });
}
