import "server-only";
import { NextResponse } from "next/server";
import * as repo from "@sitesense/database";
import { principalHas, type Permission, type Principal } from "@sitesense/policies";
import { db } from "./db";
import { getSession } from "./auth";
import { clientIp, LIMITS, rateLimit, rateLimited } from "./rate-limit";

export interface ApiContext { workspaceId: string; principal: Principal }

export function apiError(status: number, code: string, message: string, headers?: Record<string, string>) {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

/**
 * Verifies `Authorization: Bearer ss_...` with the invalid-key throttles and the per-key rate limit.
 * Returns null when the request has no Bearer token.
 */
export async function authenticateBearer(req: Request): Promise<(ApiContext & { keyId: string; scopes: string[] }) | NextResponse | null> {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  {
    // An address that sent too many invalid keys is refused before any key lookup (no guessing feedback).
    const ipKey = `api-invalid:${clientIp(req.headers)}`;
    const blocked = await rateLimited(ipKey, LIMITS.invalidApiKey.limit);
    if (blocked.limited) return apiError(429, "rate_limited", "Too many requests with invalid API keys", { "retry-after": String(blocked.retryAfterSec) });
    const key = await repo.verifyApiKey(await db(), auth.slice(7).trim());
    if (!key) {
      const bad = await rateLimit(ipKey, LIMITS.invalidApiKey.limit, LIMITS.invalidApiKey.windowMs);
      const all = await rateLimit("api-invalid:*", LIMITS.invalidApiKeyGlobal.limit, LIMITS.invalidApiKeyGlobal.windowMs);
      const over = !bad.ok ? bad : !all.ok ? all : null;
      if (over) return apiError(429, "rate_limited", "Too many requests with invalid API keys", { "retry-after": String(over.retryAfterSec) });
      return apiError(401, "unauthorized", "Invalid or revoked API key");
    }
    const rl = await rateLimit(`api:${key.id}`, LIMITS.apiKey.limit, LIMITS.apiKey.windowMs);
    if (!rl.ok) return apiError(429, "rate_limited", "Too many requests", { "retry-after": String(rl.retryAfterSec) });
    const principal: Principal = { kind: "api_key", id: key.id, scopes: key.scopes };
    return { workspaceId: key.workspaceId, principal, keyId: key.id, scopes: key.scopes };
  }
}

/** Authenticates with `Authorization: Bearer ss_...` or, for browser downloads, the session cookie. */
export async function authorize(req: Request, perm: Permission): Promise<ApiContext | NextResponse> {
  const bearer = await authenticateBearer(req);
  if (bearer instanceof NextResponse) return bearer;
  if (bearer) {
    if (!principalHas(bearer.principal, perm)) return apiError(403, "forbidden", `API key lacks scope ${perm}`);
    return { workspaceId: bearer.workspaceId, principal: bearer.principal };
  }
  const s = await getSession();
  if (!s) return apiError(401, "unauthorized", "Provide an API key as a Bearer token");
  if (!s.can(perm)) return apiError(403, "forbidden", `Role ${s.role} lacks ${perm}`);
  return { workspaceId: s.workspace.id, principal: s.principal };
}

export const isUuid = (s: string) => /^[0-9a-f-]{36}$/i.test(s);

/** Reads an optional query parameter restricted to known values; invalid values are reported, never ignored. */
export function enumParam<T extends string>(sp: URLSearchParams, name: string, allowed: readonly T[]): { value?: T; error?: NextResponse } {
  const v = sp.get(name);
  if (v === null || v === "") return {};
  if (!(allowed as readonly string[]).includes(v)) return { error: apiError(400, "invalid_parameter", `${name} must be one of: ${allowed.join(", ")}`) };
  return { value: v as T };
}
