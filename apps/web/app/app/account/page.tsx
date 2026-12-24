import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { signInOptions } from "@/lib/auth-server";
import { db } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { AccountSecurity } from "@/components/account-security";

export const metadata = { title: "Account security" };

export default async function AccountPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const m = await repo.signInMethodsOf(await db(), s.user.id);
  const o = await signInOptions();
  return (
    <>
      <PageHeader title="Account security" description={<>Signed in as {s.user.email}{m.emailVerified ? " (email confirmed)" : " (email not confirmed yet: link Google or GitHub, or use an email link, to confirm it)"}.</>} />
      {sp.link === "failed" && <p role="alert" className="mb-4 text-[13px] text-critical">That account could not be linked. Its verified email must be the same as yours ({s.user.email}), and it must not be linked to another SiteSense user.</p>}
      <AccountSecurity hasPassword={m.hasPassword} twoFactorEnabled={m.twoFactorEnabled} providers={{ google: o.google, github: o.github }} />
    </>
  );
}
