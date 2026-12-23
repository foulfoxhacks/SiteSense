"use server";
import { revalidatePath } from "next/cache";
import { connectProvider, revokeConnection, setConnectionEnabled } from "@sitesense/integrations";
import { generate, provenanceLabel } from "@sitesense/ai";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import type { FormState } from "../../actions";

const PAGE = "/app/settings/ai";
const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });

async function context() {
  const s = await requirePermission("integration.manage");
  const secretKey = process.env.SITESENSE_SECRET_KEY;
  if (!secretKey) throw new Error("SITESENSE_SECRET_KEY is not set on the server, so the API key cannot be stored. Run sitesense doctor.");
  return { s, ctx: { db: await db(), workspaceId: s.workspace.id, actorId: s.user.id, secretKey } };
}

export async function connectAnthropicAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const { ctx } = await context();
    const r = await connectProvider(ctx, "anthropic", {
      label: formData.get("label") ?? "", apiKey: formData.get("apiKey") ?? "", model: formData.get("model") ?? "",
      inputPrice: formData.get("inputPrice") ?? "", outputPrice: formData.get("outputPrice") ?? "",
      maxOutputTokens: formData.get("maxOutputTokens") ?? "", timeoutSeconds: formData.get("timeoutSeconds") ?? "",
    });
    if (!r.ok) return { error: Object.values(r.errors).join(" ") };
    revalidatePath(PAGE);
    revalidatePath("/app/settings/integrations");
    return { ok: "Connection saved. The key is encrypted and will not be shown again. Use \"Check connection\" to test it (free), and set the AI budgets before anything can run." };
  } catch (e) {
    return fail(e);
  }
}

export async function toggleAnthropicAction(formData: FormData) {
  const { ctx } = await context();
  await setConnectionEnabled(ctx, "anthropic", String(formData.get("connectionId")), formData.get("enable") === "1");
  revalidatePath(PAGE);
}

export async function removeAnthropicAction(formData: FormData) {
  const { ctx } = await context();
  await revokeConnection(ctx, "anthropic", String(formData.get("connectionId")));
  revalidatePath(PAGE);
  revalidatePath("/app/settings/integrations");
}

/** Sends one short prompt through the budgets and the log. It costs a little money with a real key. */
export async function testPromptAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const { ctx } = await context();
    const prompt = String(formData.get("prompt") ?? "").trim().slice(0, 500);
    if (!prompt) return { error: "Enter a short prompt to send." };
    const r = await generate(ctx, { purpose: "connection.test", prompt, maxTokens: 200, effort: "low" });
    revalidatePath(PAGE);
    if (!r.ok) return { error: r.message };
    return { ok: `${provenanceLabel(r.provenance)} (AI output, not reviewed): ${r.text.slice(0, 600)}` };
  } catch (e) {
    return fail(e);
  }
}
