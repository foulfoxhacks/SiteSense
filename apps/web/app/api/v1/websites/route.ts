import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";
import { authorize } from "@/lib/api";

export async function GET(req: Request) {
  const ctx = await authorize(req, "project.read");
  if (ctx instanceof NextResponse) return ctx;
  const sites = await repo.listWebsites(await db(), ctx.workspaceId);
  return NextResponse.json({ data: sites.map((w) => ({ id: w.id, url: w.url, projectId: w.projectId, crawlMaxPages: w.crawlMaxPages, recrawlIntervalHours: w.recrawlIntervalHours, createdAt: w.createdAt })) });
}
