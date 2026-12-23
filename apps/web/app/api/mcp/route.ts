/**
 * MCP over Streamable HTTP (stateless). Authenticated with a SiteSense API key as a Bearer token on
 * every request; tools are gated by the key's scopes and every call is audited. The session cookie is
 * not accepted here, and browser requests from other origins are refused (DNS rebinding).
 */
import { NextResponse } from "next/server";
import { createHttpHandler, toAuthInfo } from "@sitesense/mcp";
import { db } from "@/lib/db";
import { apiError, authenticateBearer } from "@/lib/api";

const g = globalThis as unknown as { __sitesenseMcp?: ReturnType<typeof createHttpHandler> };
const handler = () => (g.__sitesenseMcp ??= createHttpHandler(() => db(), { secretKey: process.env.SITESENSE_SECRET_KEY }));
const MAX_BODY = 1024 * 1024;

async function serve(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return apiError(403, "forbidden_origin", "Requests from other origins are refused");
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) return apiError(413, "too_large", "Request body is larger than 1 MB");
  const auth = await authenticateBearer(req);
  if (auth instanceof NextResponse) return auth;
  if (!auth) return apiError(401, "unauthorized", "Provide a SiteSense API key as a Bearer token", { "www-authenticate": 'Bearer realm="sitesense"' });
  // The body is read here so the size limit also holds for chunked requests without a content-length.
  let forward = req;
  if (req.method === "POST") {
    const body = await req.text();
    if (Buffer.byteLength(body) > MAX_BODY) return apiError(413, "too_large", "Request body is larger than 1 MB");
    forward = new Request(req.url, { method: "POST", headers: req.headers, body });
  }
  return handler().fetch(forward, { authInfo: toAuthInfo({ workspaceId: auth.workspaceId, keyId: auth.keyId, scopes: auth.scopes }) });
}

export const POST = serve;
export const GET = serve;
export const DELETE = serve;
