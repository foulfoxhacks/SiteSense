import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";
import { authorize } from "@/lib/api";

/**
 * Plugin load decisions and isolated-plugin health as reported by every SiteSense process. Instance-wide
 * (plugins are installed per server, not per workspace), so it needs integration.manage. Server file
 * paths are left out.
 */
export async function GET(req: Request) {
  const ctx = await authorize(req, "integration.manage");
  if (ctx instanceof NextResponse) return ctx;
  const rows = await repo.listPluginStatus(await db());
  return NextResponse.json({
    data: rows.map((r) => {
      const { path: _path, ...detail } = r.detail as Record<string, unknown>;
      return { name: r.name, version: r.version, mode: r.mode, decision: r.decision, process: { id: r.processId, kind: r.processKind }, ...detail, health: r.health, reportedAt: r.updatedAt };
    }),
    provenance: { source: "sitesense.plugins", certainty: "reported", note: "Written by each process when it loads plugins and when an isolated plugin's health changes." },
  });
}
