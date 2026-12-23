import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { toCsv } from "@sitesense/core";
import { db } from "@/lib/db";
import { apiError, authorize, enumParam, isUuid } from "@/lib/api";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await authorize(req, "audit.read");
  if (ctx instanceof NextResponse) return ctx;
  if (!isUuid(id)) return apiError(400, "invalid_id", "Crawl id must be a UUID");
  const d = await db();
  const crawl = await repo.getCrawl(d, ctx.workspaceId, id);
  if (!crawl) return apiError(404, "not_found", "Crawl not found");
  const sp = new URL(req.url).searchParams;
  const severity = enumParam(sp, "severity", ["critical", "high", "medium", "low", "info"] as const);
  const state = enumParam(sp, "state", ["new", "persisting", "resolved"] as const);
  const format = enumParam(sp, "format", ["json", "csv"] as const);
  const invalid = severity.error ?? state.error ?? format.error;
  if (invalid) return invalid;
  const findings = await repo.listFindings(d, ctx.workspaceId, id, { severity: severity.value, state: state.value });
  const provenance = { source: "sitesense.site-audit", method: "deterministic checks over stored crawl", certainty: "verified", crawlId: id, crawledAt: crawl.finishedAt };
  if (format.value === "csv") {
    const csv = toCsv(findings.map((f) => ({ severity: f.severity, state: f.state, check: f.checkId, category: f.category, title: f.title, affected_urls: f.affectedUrls.join(" "), evidence: JSON.stringify(f.evidence), remediation: f.remediation, source: provenance.source, certainty: provenance.certainty, observed_at: f.createdAt })));
    return new NextResponse(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="findings-${id.slice(0, 8)}.csv"` } });
  }
  return NextResponse.json({ provenance, data: findings });
}
