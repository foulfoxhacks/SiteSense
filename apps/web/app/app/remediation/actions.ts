"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import * as repo from "@sitesense/database";
import { approveRemediation, cancelRemediation, proposeRemediation, rejectRemediation, requestPreview, requestRollback, saveSiteConnection, type Person } from "@sitesense/autopilot";
import { db } from "@/lib/db";
import { requireSession } from "@/lib/auth";
import type { FormState } from "../actions";

const PAGE = "/app/remediation";
const fail = (e: unknown): FormState => ({ error: e instanceof Error ? e.message : String(e) });
const secretKey = () => process.env.SITESENSE_SECRET_KEY ?? "";
async function person(): Promise<{ ws: string; who: Person }> {
  const s = await requireSession();
  return { ws: s.workspace.id, who: { id: s.user.id, role: s.role, name: s.user.name } };
}
const refresh = (id?: string) => { revalidatePath(PAGE); if (id) revalidatePath(`${PAGE}/${id}`); };
const str = (fd: FormData, k: string) => String(fd.get(k) ?? "");

/** Builds one operation from the form's fields; the server validates it with validateOps. */
function opFrom(fd: FormData): Record<string, unknown> {
  const kind = str(fd, "kind");
  const path = str(fd, "path").trim();
  switch (kind) {
    case "set-title": case "set-meta-description": case "set-robots-meta": return { kind, path, value: str(fd, "value").trim() };
    case "set-canonical": return { kind, path, href: str(fd, "href").trim() };
    case "set-image-alt": return { kind, path, src: str(fd, "src").trim(), alt: str(fd, "alt").trim() };
    case "replace-link": return { kind, path, from: str(fd, "from").trim(), to: str(fd, "to").trim() };
    case "set-robots-txt": return { kind, content: str(fd, "content").replace(/\r\n/g, "\n") };
    case "set-sitemap": return { kind, urls: str(fd, "urls").split(/\s+/).filter(Boolean) };
    case "set-redirect": return { kind, from: str(fd, "from").trim(), to: str(fd, "to").trim(), status: Number(str(fd, "status").trim() || 301) };
    case "set-header": return { kind, source: str(fd, "source").trim(), name: str(fd, "name").trim(), value: str(fd, "value").trim() };
    case "add-json-ld": {
      try { return { kind, path, data: JSON.parse(str(fd, "data")) }; } catch { throw new Error("Structured data must be valid JSON."); }
    }
    default: throw new Error("Choose what to change.");
  }
}

export async function proposeRemediationAction(_: FormState, fd: FormData): Promise<FormState> {
  let id: string;
  try {
    const s = await requireSession();
    const r = await proposeRemediation(await db(), s.workspace.id, { kind: "user", id: s.user.id, role: s.role }, {
      websiteId: str(fd, "websiteId"), ops: [opFrom(fd)], findings: fd.getAll("finding").map(String).filter(Boolean),
    }, { secretKey: secretKey() });
    id = r.remediation.id;
  } catch (e) {
    return fail(e);
  }
  refresh();
  redirect(`${PAGE}/${id}`);
}

export async function saveSiteConnectionAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const { detection } = await saveSiteConnection(await db(), ws, who, {
      websiteId: str(fd, "websiteId"), kind: str(fd, "kind"), root: str(fd, "root"), integrationId: str(fd, "integrationId"), liveVerify: fd.get("liveVerify") === "on",
    }, { secretKey: secretKey() });
    refresh();
    return { ok: `Connected: ${detection.facts.join("; ")}.` };
  } catch (e) {
    return fail(e);
  }
}

export async function removeSiteConnectionAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const s = await requireSession();
    if (!s.can("integration.manage")) return { error: "Only owners and admins can disconnect a website." };
    await repo.deleteSiteConnection(await db(), s.workspace.id, str(fd, "websiteId"), s.user.id);
    refresh();
    return { ok: "Disconnected. Changes already proposed for it can no longer be applied." };
  } catch (e) {
    return fail(e);
  }
}

export async function approveRemediationAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = str(fd, "id");
    await approveRemediation(await db(), ws, who, id, str(fd, "fingerprint"));
    refresh(id);
    return { ok: "Approved. The change is applied and verified within a minute; this page shows the result." };
  } catch (e) {
    return fail(e);
  }
}

export async function rejectRemediationAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = str(fd, "id");
    await rejectRemediation(await db(), ws, who, id, str(fd, "note"));
    refresh(id);
    return { ok: "Rejected." };
  } catch (e) {
    return fail(e);
  }
}

export async function cancelRemediationAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = str(fd, "id");
    const r = await cancelRemediation(await db(), ws, who, id);
    refresh(id);
    return { ok: r === "requested" ? "Stopping. Anything already written is put back." : "Cancelled." };
  } catch (e) {
    return fail(e);
  }
}

export async function rollbackRemediationAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = str(fd, "id");
    await requestRollback(await db(), ws, who, id);
    refresh(id);
    return { ok: "Rolling back. If the site changed since, nothing is written and this page says so." };
  } catch (e) {
    return fail(e);
  }
}

export async function previewRemediationAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const { ws, who } = await person();
    const id = str(fd, "id");
    await requestPreview(await db(), ws, who, id);
    refresh(id);
    return { ok: "Preview queued. Reload the page in a minute for the result." };
  } catch (e) {
    return fail(e);
  }
}
