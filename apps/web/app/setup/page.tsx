import { redirect } from "next/navigation";
import { userCount } from "@sitesense/database";
import { db } from "@/lib/db";
import { SetupForm } from "@/components/auth-forms";

export const metadata = { title: "Set up" };

export default async function SetupPage() {
  if ((await userCount(await db())) > 0) redirect("/login");
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-xl">
        <h1 className="text-[18px] font-semibold">Set up SiteSense</h1>
        <p className="mb-5 mt-1 text-[13px] text-muted">Create the first administrator. This page disappears once an account exists.</p>
        <div className="rounded-md border border-line bg-surface p-6"><SetupForm /></div>
      </div>
    </main>
  );
}
