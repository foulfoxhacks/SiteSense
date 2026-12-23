"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import * as repo from "@sitesense/database";
import type { CrawlPage } from "@sitesense/crawling";
import { createDraft, draftPageFromSnapshot, editDraft, isDraftKind, reviewDraft } from "@sitesense/content";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import type { FormState } from "../actions";

const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });

/** Generates a draft from a crawled page and its audit findings. It only stores the draft for review. */
export async function createDraftAction(_: FormState, fd: FormData): Promise<FormState> {
  let id: string;
  try {
    const s = await requirePermission("project.write");
    const secretKey = process.env.SITESENSE_SECRET_KEY;
    if (!secretKey) return { error: "SITESENSE_SECRET_KEY is not set on the server, so the stored API key cannot be read. Run sitesense doctor." };
    const d = await db();
    const kind = fd.get("kind");
    if (!isDraftKind(kind)) return { error: "Choose what to draft." };
    const crawl = await repo.getCrawl(d, s.workspace.id, String(fd.get("crawlId") ?? ""));
    if (!crawl || crawl.status !== "succeeded") return { error: "That crawl is not available. Reload the page." };
    const row = await repo.getPage(d, s.workspace.id, crawl.id, String(fd.get("url") ?? ""));
    const page = row ? draftPageFromSnapshot(row.snapshot as CrawlPage) : null;
    if (!row || !page || row.status !== 200) return { error: "Choose a page that returned HTML in this crawl." };
    const findings = (await repo.listFindings(d, s.workspace.id, crawl.id)).filter((f) => f.state !== "resolved" && f.affectedUrls.includes(row.url)).slice(0, 20);
    const r = await createDraft({ db: d, workspaceId: s.workspace.id, secretKey, actorId: s.user.id }, {
      websiteId: crawl.websiteId, crawlId: crawl.id, crawledAt: crawl.finishedAt ?? crawl.createdAt, kind, page,
      findings: findings.map((f) => ({ id: f.id, checkId: f.checkId, title: f.title, evidence: f.evidence })),
      focus: String(fd.get("focus") ?? "").trim() || undefined,
    });
    revalidatePath("/app/settings/ai");
    if (!r.ok) return { error: r.message };
    id = r.draft.id;
  } catch (e) {
    return fail(e);
  }
  revalidatePath("/app/content");
  redirect(`/app/content/${id}`);
}

export async function editDraftAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("project.write");
    const id = String(fd.get("id") ?? "");
    const r = await editDraft({ db: await db(), workspaceId: s.workspace.id, actorId: s.user.id }, id, String(fd.get("body") ?? ""));
    if (!r.ok) return { error: r.message };
    revalidatePath(`/app/content/${id}`);
    revalidatePath("/app/content");
    return { ok: r.reopened ? "Saved. The draft was approved before, so it is back to awaiting review." : "Saved." };
  } catch (e) {
    return fail(e);
  }
}

export async function reviewDraftAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const s = await requirePermission("project.write");
    const id = String(fd.get("id") ?? "");
    const decision = fd.get("decision");
    if (decision !== "approved" && decision !== "discarded") return { error: "Choose approve or discard." };
    const r = await reviewDraft({ db: await db(), workspaceId: s.workspace.id, actorId: s.user.id }, id, decision, String(fd.get("note") ?? ""));
    if (!r.ok) return { error: r.message };
    revalidatePath(`/app/content/${id}`);
    revalidatePath("/app/content");
    return { ok: decision === "approved" ? "Approved. SiteSense does not publish drafts: copy it to your site yourself." : "Discarded." };
  } catch (e) {
    return fail(e);
  }
}
