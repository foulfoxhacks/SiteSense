import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { signInOptions } from "@/lib/auth-server";
import { db } from "@/lib/db";
import { buttonClass, Denied, PageHeader, Panel } from "@/components/ui";
import { AddMemberForm } from "@/components/member-forms";
import { removeMemberAction } from "./actions";

export const metadata = { title: "Members" };

export default async function MembersPage() {
  const s = await requireSession();
  if (!s.can("user.manage")) return (<><PageHeader title="Members" /><Denied permission="user.manage" /></>);
  const members = await repo.listMembers(await db(), s.workspace.id);
  const o = await signInOptions();
  return (
    <>
      <PageHeader title="Members" description="People who can sign in to this workspace. There is no public sign-up: add people here. A new member signs in with the initial password you set, an emailed link, or Google or GitHub under a confirmed address; they can add a passkey under Account security." />
      <Panel title="Add a member" className="mb-5"><AddMemberForm canAddOwner={s.role === "owner"} emailReady={o.email} /></Panel>
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Email</th><th>Name</th><th>Role</th><th>Sign-in methods</th><th>Two-factor</th><th><span className="sr-only">Remove</span></th></tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>{m.email}{m.disabled && <span className="ml-1 text-muted">(disabled)</span>}</td>
                <td>{m.name}</td>
                <td>{m.role}</td>
                <td className="text-[12px]">{m.methods.length ? m.methods.join(", ") : <span className="text-muted">none yet</span>}</td>
                <td>{m.twoFactorEnabled ? "on" : <span className="text-muted">off</span>}</td>
                <td className="text-right">{m.id !== s.user.id && (m.role !== "owner" || s.role === "owner") && <form action={removeMemberAction}><input type="hidden" name="userId" value={m.id} /><button className={buttonClass.danger} type="submit">Remove</button></form>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
