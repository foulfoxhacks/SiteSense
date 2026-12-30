"use client";
import { useActionState } from "react";
import { addMemberAction, type MemberFormState } from "@/app/app/settings/members/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

export function AddMemberForm({ canAddOwner, emailReady }: { canAddOwner: boolean; emailReady: boolean }) {
  const [state, action, pending] = useActionState<MemberFormState, FormData>(addMemberAction, undefined);
  return (
    <form action={action} className="grid gap-3 md:grid-cols-4 md:items-end">
      <div><label htmlFor="m-email" className={labelClass}>Email</label><input id="m-email" name="email" type="email" required className={inputClass} /></div>
      <div><label htmlFor="m-name" className={labelClass}>Name (optional)</label><input id="m-name" name="name" className={inputClass} /></div>
      <div><label htmlFor="m-role" className={labelClass}>Role</label>
        <select id="m-role" name="role" defaultValue="viewer" className={inputClass}>
          {canAddOwner && <option value="owner">Owner</option>}
          <option value="admin">Admin</option><option value="editor">Editor</option><option value="viewer">Viewer</option>
        </select></div>
      <div><label htmlFor="m-pw" className={labelClass}>Initial password (optional, 10+)</label><input id="m-pw" name="password" type="password" autoComplete="new-password" minLength={10} className={inputClass} /></div>
      <label className="flex items-center gap-2 text-[12px] text-muted md:col-span-4">
        <input type="checkbox" name="confirmed" className="accent-[var(--accent)]" />
        I confirmed this address belongs to them (lets them sign in with Google or GitHub under it right away)
      </label>
      <label className="flex items-center gap-2 text-[12px] text-muted md:col-span-4">
        <input type="checkbox" name="sendInvite" disabled={!emailReady} defaultChecked={emailReady} className="accent-[var(--accent)]" />
        {emailReady ? "Email them a link that confirms the address and signs them in" : "Email invitations need the instance sender (SITESENSE_SMTP_URL, not set)"}
      </label>
      <div className="md:col-span-4 flex items-center gap-3">
        <button className={buttonClass.primary} disabled={pending} type="submit">{pending ? "Adding…" : "Add member"}</button>
        {state?.error && <p role="alert" className="text-[13px] text-critical">{state.error}</p>}
        {state?.ok && <p role="status" className="text-[13px] text-ok">{state.ok}</p>}
      </div>
    </form>
  );
}
