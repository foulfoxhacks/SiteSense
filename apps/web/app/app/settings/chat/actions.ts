"use server";
import { revalidatePath } from "next/cache";
import * as repo from "@sitesense/database";
import { connectProvider, revokeConnection, setConnectionEnabled } from "@sitesense/integrations";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import type { FormState } from "../../actions";

const PAGE = "/app/settings/chat";
const PROVIDERS = new Set(["discord", "telegram"]);
const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });

async function context() {
  const s = await requirePermission("integration.manage");
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set on the server, so the credential cannot be stored. Run sitesense doctor.");
  return { ctx: { db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey } };
}
const provider = (fd: FormData) => {
  const p = String(fd.get("provider") ?? "");
  if (!PROVIDERS.has(p)) throw new Error("Unknown chat provider");
  return p;
};

export async function connectChatAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ctx } = await context();
    const p = provider(fd);
    const r = await connectProvider(ctx, p, {
      label: fd.get("label") ?? "", webhookUrl: fd.get("webhookUrl") ?? "", botToken: fd.get("botToken") ?? "", chatId: fd.get("chatId") ?? "", events: fd.getAll("events").map(String),
    });
    if (!r.ok) return { error: Object.values(r.errors).join(" ") };
    revalidatePath(PAGE);
    revalidatePath("/app/settings/integrations");
    return { ok: `Saved. The ${p === "discord" ? "webhook URL" : "bot token"} is encrypted and will not be shown again. Use "Check connection" (posts nothing) or "Send test message".` };
  } catch (e) {
    return fail(e);
  }
}

export async function toggleChatAction(fd: FormData) {
  const { ctx } = await context();
  await setConnectionEnabled(ctx, provider(fd), String(fd.get("connectionId")), fd.get("enable") === "1");
  revalidatePath(PAGE);
}

export async function removeChatAction(fd: FormData) {
  const { ctx } = await context();
  await revokeConnection(ctx, provider(fd), String(fd.get("connectionId")));
  revalidatePath(PAGE);
  revalidatePath("/app/settings/integrations");
}

/** Queues one test message to this connection only; the worker posts it. */
export async function testChatAction(fd: FormData) {
  const { ctx } = await context();
  const id = String(fd.get("connectionId"));
  const row = (await repo.listIntegrations(ctx.db, ctx.workspaceId)).find((r) => r.id === id && PROVIDERS.has(r.provider) && r.status === "connected");
  if (!row) throw new Error("Turn the connection on before sending a test message");
  await repo.queueChatDeliveries(ctx.db, ctx.workspaceId, "chat.test", {}, id);
  revalidatePath(PAGE);
}
