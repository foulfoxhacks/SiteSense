import Link from "next/link";
import { redirect } from "next/navigation";
import { userCount } from "@sitesense/database";
import { db } from "@/lib/db";
import { getSession } from "@/lib/auth";
import { LoginForm } from "@/components/auth-forms";

export const metadata = { title: "Sign in" };

export default async function LoginPage() {
  if ((await userCount(await db())) === 0) redirect("/setup");
  if (await getSession()) redirect("/app");
  return (
    <main className="flex min-h-dvh items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <Link href="/" className="mb-6 block text-[15px] font-semibold">SiteSense</Link>
        <div className="rounded-md border border-line bg-surface p-6">
          <h1 className="mb-4 text-[16px] font-semibold">Sign in</h1>
          <LoginForm />
        </div>
        <p className="mt-4 text-[12px] text-muted">Forgot your password? An administrator can reset it on the server with <code className="font-mono">sitesense users reset-password &lt;email&gt;</code>.</p>
      </div>
    </main>
  );
}
