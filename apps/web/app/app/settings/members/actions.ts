"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import * as repo from "@sitesense/database";
import { withClientAddress } from "@sitesense/auth";
import type { Role } from "@sitesense/policies";
import { requirePermission } from "@/lib/auth";
import { getAuth, signInOptions } from "@/lib/auth-server";
import { db } from "@/lib/db";

export type MemberFormState = { error?: string; ok?: string } | undefined;
const ROLES: Role[] = ["owner", "admin", "editor", "viewer"];

/**
 * Adds a member (an administrator's invitation). There is no self-registration: this, /setup and the
 * CLI are the only ways a user appears. Only owners can add owners.
 */
export async function addMemberAction(_: MemberFormState, fd: FormData): Promise<MemberFormState> {
  try {
    const s = await requirePermission("user.manage");
    const role = String(fd.get("role") ?? "viewer") as Role;
    if (!ROLES.includes(role)) return { error: "Choose a role." };
    if (role === "owner" && s.role !== "owner") return { error: "Only an owner can add another owner." };
    const password = String(fd.get("password") ?? "");
    const d = await db();
    const { user, created } = await repo.addMember(d, {
      workspaceId: s.workspace.id, email: String(fd.get("email") ?? ""), name: String(fd.get("name") ?? ""), role,
      password: password ? password : undefined, invitedBy: s.user.id,
    });
    const notes: string[] = [created ? `Added ${user.email} as ${role}.` : `${user.email} already had an account and is now ${role} here.`];
    if (created && fd.get("confirmed") === "on") {
      await repo.setEmailVerified(d, user.id, true);
      await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "member.email-confirmed", target: user.id });
      notes.push("Email marked as confirmed, so Google or GitHub sign-in works for it.");
    }
    if (created && fd.get("sendInvite") === "on") {
      if ((await signInOptions()).email) {
        await (await getAuth()).api.sendVerificationEmail({ body: { email: user.email, callbackURL: "/app/account" }, headers: withClientAddress(await headers()) });
        notes.push("Invitation email sent.");
      } else notes.push("Email is not set up, so no invitation was sent: tell them how to sign in yourself.");
    }
    revalidatePath("/app/settings/members");
    return { ok: notes.join(" ") };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function removeMemberAction(fd: FormData) {
  const s = await requirePermission("user.manage");
  const userId = String(fd.get("userId") ?? "");
  const members = await repo.listMembers(await db(), s.workspace.id);
  const target = members.find((m) => m.id === userId);
  if (target?.role === "owner" && s.role !== "owner") throw new Error("Only an owner can remove an owner.");
  await repo.removeMember(await db(), s.workspace.id, userId, s.user.id);
  revalidatePath("/app/settings/members");
}
