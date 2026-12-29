import { NextResponse } from "next/server";
import { adapterCapabilityMatrix, PATCH_KINDS, PATCH_LABELS } from "@sitesense/adapters";
import { authorize } from "@/lib/api";

/**
 * The capability matrix of the framework adapters installed on this server: for every adapter and
 * every typed operation, supported, partial (with the condition) or unsupported (with the reason).
 * The same for every workspace; it describes code, not data.
 */
export async function GET(req: Request) {
  const ctx = await authorize(req, "project.read");
  if (ctx instanceof NextResponse) return ctx;
  return NextResponse.json({
    data: adapterCapabilityMatrix(),
    operations: PATCH_KINDS.map((kind) => ({ kind, label: PATCH_LABELS[kind] })),
    provenance: { source: "sitesense.adapters", certainty: "declared", note: "Declared by each adapter next to its code and checked by tests against what its plan() does. Plugin adapters without a declared matrix claim nothing beyond the operations they list." },
  });
}
