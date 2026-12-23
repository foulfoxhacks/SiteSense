import "server-only";
import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { principalHas, type Permission, type Principal } from "@sitesense/policies";
import { db } from "./db";
import { getSession } from "./auth";
import { rateLimit } from "./rate-limit";

export interface ApiContext { workspaceId: string; principal: Principal }

export function apiError(status: number, code: string, message: string, headers?: Record<string, string>) {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

/** Authenticates with `Authorization: Bearer ss_...` or, for browser downloads, the session cookie. */
export async function authorize(req: Request, perm: Permission): Promise<ApiContext | NextResponse> {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const key = await repo.verifyApiKey(await db(), auth.slice(7).trim());
    if (!key) return apiError(401, "unauthorized", "Invalid or revoked API key");
    const rl = rateLimit(`api:${key.id}`, 120, 60_000);
    if (!rl.ok) return apiError(429, "rate_limited", "Too many requests", { "retry-after": String(rl.retryAfterSec) });
    const principal: Principal = { kind: "api_key", id: key.id, scopes: key.scopes };
    if (!principalHas(principal, perm)) return apiError(403, "forbidden", `API key lacks scope ${perm}`);
    return { workspaceId: key.workspaceId, principal };
  }
  const s = await getSession();
  if (!s) return apiError(401, "unauthorized", "Provide an API key as a Bearer token");
  if (!s.can(perm)) return apiError(403, "forbidden", `Role ${s.role} lacks ${perm}`);
  return { workspaceId: s.workspace.id, principal: s.principal };
}

export const isUuid = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
