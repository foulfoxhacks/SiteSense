"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { approvePost, cancelPost, createPost, editPost, rejectPost, submitPost, type Person } from "@sitesense/autopilot";
import { connectProvider, revokeConnection, setConnectionEnabled } from "@sitesense/integrations";
import { db } from "@/lib/db";
import { privateOptInRefusal } from "@/lib/private-network";
import { requirePermission, requireSession } from "@/lib/auth";
import type { FormState } from "../actions";

const PAGE = "/app/publish";
const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });
async function person(): Promise<{ ws: string; who: Person }> {
  const s = await requireSession();
  return { ws: s.workspace.id, who: { id: s.user.id, role: s.role, name: s.user.name } };
}
const content = (fd: FormData) => ({ text: String(fd.get("text") ?? ""), visibility: String(fd.get("visibility") ?? "public"), language: String(fd.get("language") ?? "").trim() || null });
const refresh = (id?: string) => { revalidatePath(PAGE); if (id) revalidatePath(`${PAGE}/${id}`); };

export async function createPostAction(_: FormState, fd: FormData): Promise<FormState> {
  let id: string;
  try {
    const { ws, who } = await person();
    const p = await createPost(await db(), ws, who, { integrationId: String(fd.get("integrationId") ?? ""), ...content(fd) });
    if (fd.get("submit") === "1") await submitPost(await db(), ws, who, p.id);
    id = p.id;
  } catch (e) {
    return fail(e);
  }
  refresh();
  redirect(`${PAGE}/${id}`);
}

export async function editPostAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = String(fd.get("id"));
    const before = String(fd.get("status") ?? "");
    await editPost(await db(), ws, who, id, content(fd));
    refresh(id);
    return { ok: before === "in_review" || before === "rejected" ? "Saved. The post is a draft again; send it for review when it is ready." : "Saved." };
  } catch (e) {
    return fail(e);
  }
}

export async function submitPostAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = String(fd.get("id"));
    await submitPost(await db(), ws, who, id);
    refresh(id);
    return { ok: "Sent for review. An owner or admin has to approve it." };
  } catch (e) {
    return fail(e);
  }
}

/** `publishAt` comes from a datetime-local field plus the browser's offset in minutes, so the time is the one the reviewer saw. */
export async function approvePostAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = String(fd.get("id"));
    let at = new Date();
    if (fd.get("when") === "later") {
      const local = String(fd.get("publishAt") ?? "");
      const offset = Number(fd.get("tzOffset") ?? 0);
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
      if (!m || !Number.isFinite(offset)) return { error: "Choose the date and time to publish." };
      at = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!) + offset * 60_000);
      if (at.getTime() < Date.now() - 60_000) return { error: "That time has passed. Choose a later one, or publish now." };
    }
    await approvePost(await db(), ws, who, id, String(fd.get("contentHash") ?? ""), at);
    refresh(id);
    return { ok: fd.get("when") === "later" ? "Approved and scheduled." : "Approved. It will be published within a minute." };
  } catch (e) {
    return fail(e);
  }
}

export async function rejectPostAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = String(fd.get("id"));
    await rejectPost(await db(), ws, who, id, String(fd.get("note") ?? ""));
    refresh(id);
    return { ok: "Rejected. The author can edit it and send it again." };
  } catch (e) {
    return fail(e);
  }
}

export async function cancelPostAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = String(fd.get("id"));
    await cancelPost(await db(), ws, who, id);
    refresh(id);
    return { ok: "Cancelled. Nothing will be published." };
  } catch (e) {
    return fail(e);
  }
}

// ---- Connections ------------------------------------------------------------------

async function integrationContext() {
  const s = await requirePermission("integration.manage");
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set on the server, so the token cannot be stored. Run sitesense doctor.");
  return { db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey };
}

export async function connectMastodonAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const ctx = await integrationContext();
    { const refusal = privateOptInRefusal(fd.get("allowPrivate") === "on"); if (refusal) return { error: refusal }; }
    const r = await connectProvider(ctx, "mastodon", { label: fd.get("label") ?? "", instance: fd.get("instance") ?? "", token: fd.get("token") ?? "", allowPrivateNetwork: fd.get("allowPrivate") === "on" });
    if (!r.ok) return { error: Object.values(r.errors).join(" ") };
    refresh();
    revalidatePath("/app/settings/integrations");
    return { ok: "Saved. The token is encrypted and will not be shown again. Nothing is posted until a post is approved." };
  } catch (e) {
    return fail(e);
  }
}

export async function toggleMastodonAction(fd: FormData) {
  const ctx = await integrationContext();
  await setConnectionEnabled(ctx, "mastodon", String(fd.get("connectionId")), fd.get("enable") === "1");
  refresh();
}

export async function removeMastodonAction(fd: FormData) {
  const ctx = await integrationContext();
  await revokeConnection(ctx, "mastodon", String(fd.get("connectionId")));
  refresh();
}
