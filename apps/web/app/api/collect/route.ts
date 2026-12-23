import { collect, collectPreflight } from "@sitesense/conversion-pilot/ingest";
import { db } from "@/lib/db";
import { clientIp } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Public event collection for ConversionPilot. Called by the tracking script from other websites:
 * CORS is limited to each site's allowed origins, payloads to 2 KB, and requests are rate limited
 * with the shared database limiter. No cookie or IP address is stored (docs/conversions.md).
 */
export async function POST(req: Request) {
  return collect(await db(), req, { ip: clientIp(req.headers) });
}

export async function OPTIONS(req: Request) {
  return collectPreflight(await db(), req);
}
