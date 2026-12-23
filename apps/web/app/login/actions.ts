"use server";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import * as repo from "@sitesense/database";
import { db } from "@/lib/db";
import { SESSION_COOKIE } from "@/lib/auth";
import { clientIp, LIMITS, rateLimit } from "@/lib/rate-limit";

export type AuthState = { error?: string } | undefined;

async function startSession(userId: string) {
  const token = await repo.createSession(await db(), userId);
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 7 * 86400 });
}

export async function login(_: AuthState, formData: FormData): Promise<AuthState> {
  const email = String(formData.get("email") ?? "").trim();
  const ip = clientIp(await headers());
  const perAddress = await rateLimit(`login:${ip}:${email.toLowerCase()}`, LIMITS.login.limit, LIMITS.login.windowMs);
  const perEmail = await rateLimit(`login-email:${email.toLowerCase()}`, LIMITS.loginPerEmail.limit, LIMITS.loginPerEmail.windowMs);
  const rl = !perAddress.ok ? perAddress : perEmail;
  if (!rl.ok) return { error: `Too many sign-in attempts. Try again in ${Math.ceil(rl.retryAfterSec / 60)} minutes.` };
  const user = await repo.authenticate(await db(), email, String(formData.get("password") ?? ""));
  if (!user) return { error: "Email or password is incorrect." };
  await startSession(user.id);
  await repo.audit(await db(), { actorKind: "user", actorId: user.id, action: "auth.login", data: { ip } });
  redirect("/app");
}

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
  await startSession(b.user.id);
  redirect("/app/websites");
}
