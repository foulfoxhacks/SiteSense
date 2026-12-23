"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { connectProvider, revokeConnection, setConnectionEnabled } from "@sitesense/integrations";
import { propose } from "@sitesense/autopilot";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import type { FormState } from "../actions";

const PAGE = "/app/developer";
const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });

async function context() {
  const s = await requirePermission("integration.manage");
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set on the server, so the token cannot be stored. Run sitesense doctor.");
  return { ctx: { db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey } };
}

export async function connectGithubAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ctx } = await context();
    const r = await connectProvider(ctx, "github", { label: fd.get("label") ?? "", token: fd.get("token") ?? "", repos: fd.get("repos") ?? "" });
    if (!r.ok) return { error: Object.values(r.errors).join(" ") };
    revalidatePath(PAGE);
    revalidatePath("/app/settings/integrations");
    return { ok: "Saved. The token is encrypted and will not be shown again. Use \"Check connection\", then \"Read now\"; after that SiteSense reads the repositories once a day." };
  } catch (e) {
    return fail(e);
  }
}

export async function toggleGithubAction(fd: FormData) {
  const { ctx } = await context();
  await setConnectionEnabled(ctx, "github", String(fd.get("connectionId")), fd.get("enable") === "1");
  revalidatePath(PAGE);
}

export async function removeGithubAction(fd: FormData) {
  const { ctx } = await context();
  await revokeConnection(ctx, "github", String(fd.get("connectionId")));
  revalidatePath(PAGE);
}

export async function collectGithubNowAction(fd: FormData) {
  const s = await requirePermission("crawl.run");
  const a = await propose(await db(), { workspaceId: s.workspace.id, operation: "github.collect", input: { connectionId: String(fd.get("connectionId")) }, trigger: "user", principal: s.principal });
  revalidatePath(PAGE);
  redirect(`/app/automation/${a.id}`);
}
