import { handleAuthRequest } from "@sitesense/auth";
import { getAuth } from "@/lib/auth-server";
import { db } from "@/lib/db";

/**
 * Better Auth's endpoints (/api/auth/*), behind SiteSense's client-address rule and database-backed
 * rate limits (packages/auth/src/handler.ts).
 */
async function handle(req: Request) {
  return handleAuthRequest(await getAuth(), await db(), req);
}

export const GET = handle;
export const POST = handle;
