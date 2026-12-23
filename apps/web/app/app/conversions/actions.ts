"use server";
import { revalidatePath } from "next/cache";
import * as repo from "@sitesense/database";
import {
  addExperiment, addFunnel, addGoal, enableTracking, startExperiment, stopExperiment, updateTrackingSettings,
} from "@sitesense/conversion-pilot/ingest";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import type { FormState } from "../actions";

const PAGE = "/app/conversions";
const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });
const str = (fd: FormData, k: string) => String(fd.get(k) ?? "");

/** The tracking settings row, checked to belong to the signed-in workspace. */
async function siteOf(workspaceId: string, siteId: string) {
  const site = (await repo.listConversionSites(await db(), workspaceId)).find((x) => x.id === siteId);
  if (!site) throw new Error("Tracking settings not found in this workspace");
  return site;
}

export async function enableTrackingAction(formData: FormData) {
  const s = await requirePermission("integration.manage");
  await enableTracking(await db(), s.workspace.id, str(formData, "websiteId"), s.user.id);
  revalidatePath(PAGE);
}

export async function updateTrackingAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("integration.manage");
    const r = await updateTrackingSettings(await db(), s.workspace.id, str(formData, "siteId"), {
      enabled: formData.get("enabled") === "on", identity: str(formData, "identity"), origins: str(formData, "origins"), retentionDays: str(formData, "retentionDays"),
    }, s.user.id);
    if (!r.ok) return { error: r.error };
    revalidatePath(PAGE);
    return { ok: "Tracking settings saved. If you changed visitor identification, update data-identity in the script tag too." };
  } catch (e) {
    return fail(e);
  }
}

export async function purgeTrackingAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("integration.manage");
    if (formData.get("confirm") !== "on") return { error: "Tick the box to confirm that every collected event of this website will be deleted." };
    const site = await siteOf(s.workspace.id, str(formData, "siteId"));
    const d = await db();
    const n = await repo.purgeConversionSite(d, s.workspace.id, site.id);
    await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "conversion.purge", target: site.id, data: { rows: n } });
    revalidatePath(PAGE);
    return { ok: `Deleted ${n.toLocaleString()} stored ${n === 1 ? "record" : "records"}. Settings, goals, funnels and experiments were kept.` };
  } catch (e) {
    return fail(e);
  }
}

export async function addGoalAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("project.write");
    const r = await addGoal(await db(), s.workspace.id, str(formData, "siteId"), { name: str(formData, "name"), kind: str(formData, "kind"), match: str(formData, "match") });
    if (!r.ok) return { error: r.error };
    revalidatePath(PAGE);
    return { ok: `Goal “${r.goal.name}” added.` };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteGoalAction(formData: FormData) {
  const s = await requirePermission("project.write");
  await repo.deleteGoal(await db(), s.workspace.id, str(formData, "goalId"));
  revalidatePath(PAGE);
}

export async function addFunnelAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("project.write");
    const kinds = formData.getAll("stepKind").map(String);
    const matches = formData.getAll("stepMatch").map(String);
    const r = await addFunnel(await db(), s.workspace.id, str(formData, "siteId"), { name: str(formData, "name"), steps: matches.map((match, i) => ({ kind: kinds[i] ?? "path", match })) });
    if (!r.ok) return { error: r.error };
    revalidatePath(PAGE);
    return { ok: `Funnel “${r.funnel.name}” added.` };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteFunnelAction(formData: FormData) {
  const s = await requirePermission("project.write");
  await repo.deleteFunnel(await db(), s.workspace.id, str(formData, "funnelId"));
  revalidatePath(PAGE);
}

export async function addExperimentAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("project.write");
    const r = await addExperiment(await db(), s.workspace.id, str(formData, "siteId"), {
      key: str(formData, "key"), name: str(formData, "name"), variantA: str(formData, "variantA"), variantB: str(formData, "variantB"), goalId: str(formData, "goalId"),
    }, s.user.id);
    if (!r.ok) return { error: r.error };
    revalidatePath(PAGE);
    return { ok: `Experiment “${r.experiment.name}” saved as a draft. Add the code to your page, then start it.` };
  } catch (e) {
    return fail(e);
  }
}

export async function experimentStatusAction(_: FormState, formData: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("project.write");
    const id = str(formData, "experimentId");
    if (formData.get("to") === "running") await startExperiment(await db(), s.workspace.id, id, s.user.id);
    else await stopExperiment(await db(), s.workspace.id, id, s.user.id);
    revalidatePath(PAGE);
    revalidatePath(`${PAGE}/experiments/${id}`);
    return { ok: formData.get("to") === "running" ? "Experiment started." : "Experiment stopped. Its results stay available." };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteExperimentAction(formData: FormData) {
  const s = await requirePermission("project.write");
  const d = await db();
  const id = str(formData, "experimentId");
  if (await repo.deleteExperiment(d, s.workspace.id, id)) await repo.audit(d, { workspaceId: s.workspace.id, actorKind: "user", actorId: s.user.id, action: "experiment.delete", target: id });
  revalidatePath(PAGE);
}
