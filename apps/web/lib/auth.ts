import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { withClientAddress } from "@sitesense/auth";
import * as repo from "@sitesense/database";
import { principalHas, type Permission, type Principal, type Role } from "@sitesense/policies";
import { db } from "./db";
import { getAuth } from "./auth-server";

export const WS_COOKIE = "ss_ws";

export interface SessionContext {
  user: { id: string; name: string; email: string };
  workspace: { id: string; name: string; autonomy: string };
  workspaces: Array<{ id: string; name: string; role: Role }>;
  role: Role;
  principal: Principal;
  can: (p: Permission) => boolean;
}

/**
 * The signed-in user (a Better Auth session) with their workspaces and role. Null when there is no
 * valid session, the user is disabled, or they belong to no workspace.
 */
export async function getSession(): Promise<SessionContext | null> {
  const jar = await cookies();
  const auth = await getAuth();
  const session = await auth.api.getSession({ headers: withClientAddress(await headers()) });
  if (!session) return null;
  const d = await db();
  const user = await repo.getUser(d, session.user.id);
  if (!user || user.disabled) return null;
  const ms = await repo.membershipsOf(d, user.id);
  if (!ms.length) return null;
  const chosen = ms.find((m) => m.workspace.id === jar.get(WS_COOKIE)?.value) ?? ms[0]!;
  const role = chosen.role as Role;
  const principal: Principal = { kind: "user", id: user.id, role };
  return {
    user: { id: user.id, name: user.name, email: user.email },
    workspace: { id: chosen.workspace.id, name: chosen.workspace.name, autonomy: chosen.workspace.autonomy },
    workspaces: ms.map((m) => ({ id: m.workspace.id, name: m.workspace.name, role: m.role as Role })),
    role,
    principal,
    can: (p) => principalHas(principal, p),
  };
}

export async function requireSession(): Promise<SessionContext> {
  const s = await getSession();
  if (!s) redirect("/login");
  return s;
}

/** For server actions: throws instead of redirecting when the permission is missing. */
export async function requirePermission(p: Permission): Promise<SessionContext> {
  const s = await requireSession();
  if (!s.can(p)) throw new Error(`Your role (${s.role}) does not have the ${p} permission`);
  return s;
}
