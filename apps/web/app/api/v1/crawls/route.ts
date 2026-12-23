import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";
import { authorize, isUuid } from "@/lib/api";

export async function GET(req: Request) {
  const ctx = await authorize(req, "audit.read");
  if (ctx instanceof NextResponse) return ctx;
  const websiteId = new URL(req.url).searchParams.get("websiteId") ?? undefined;
  const crawls = await repo.listCrawls(await db(), ctx.workspaceId, websiteId && isUuid(websiteId) ? websiteId : undefined, 100);
  return NextResponse.json({ data: crawls.map(({ checkpoint: _c, robotsTxt: _r, ...c }) => c) });
}
