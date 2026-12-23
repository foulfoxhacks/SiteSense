import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";
import { apiError, authorize, isUuid } from "@/lib/api";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await authorize(req, "project.read");
  if (ctx instanceof NextResponse) return ctx;
  if (!isUuid(id)) return apiError(400, "invalid_id", "Action id must be a UUID");
  const d = await db();
  const a = await repo.getAction(d, ctx.workspaceId, id);
  if (!a) return apiError(404, "not_found", "Action not found");
  return NextResponse.json({ data: { ...a, events: await repo.actionEventsFor(d, ctx.workspaceId, id) } });
}
