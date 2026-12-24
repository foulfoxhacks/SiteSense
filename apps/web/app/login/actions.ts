"use server";
import { redirect } from "next/navigation";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";

export type AuthState = { error?: string } | undefined;

/**
 * /setup: creates the first administrator, only while no user exists. Signing in happens on /login
 * (through Better Auth), so setup never issues a session itself.
 */
export async function setup(_: AuthState, formData: FormData): Promise<AuthState> {
  const d = await db();
  if ((await repo.userCount(d)) > 0) return { error: "Setup is already complete. Sign in instead." };
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!/^\S+@\S+\.\S+$/.test(email)) return { error: "Enter a valid email address." };
  if (password.length < 10) return { error: "Use a password of at least 10 characters." };
  if (password !== String(formData.get("confirm") ?? "")) return { error: "The passwords don't match." };
  const b = await repo.bootstrap(d, {
    organization: String(formData.get("org") || "My Organization"),
    workspace: String(formData.get("workspace") || "Main"),
    email, name: String(formData.get("name") || "Administrator"), password,
  });
  await repo.createProject(d, b.workspace.id, "Default project");
  redirect("/login?setup=1");
}
