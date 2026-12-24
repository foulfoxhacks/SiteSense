import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { userCount } from "@sitesense/database";
import { db } from "@/lib/db";
import { getSession } from "@/lib/auth";
import { signInOptions } from "@/lib/auth-server";
import { AuthFrame } from "@/lib/auth-page";
import { SignInForm } from "@/components/auth-forms";

export const metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  if ((await userCount(await db())) === 0) redirect("/setup");
  if (await getSession()) redirect("/app");
  const sp = await searchParams;
  const options = await signInOptions();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const notice = sp.setup ? "Administrator created. Sign in to continue." : sp.reset ? "Password changed. Sign in with the new password." : null;
  return (
    <AuthFrame
      title="Sign in"
      nonce={nonce}
      turnstile={!!options.turnstileSiteKey}
      footer={options.email
        ? <p><Link className="text-accent hover:underline" href="/forgot-password">Forgot your password?</Link></p>
        : <p>Forgot your password? Email is not set up on this server, so reset links cannot be sent. An administrator can reset it with <code className="font-mono">sitesense users reset-password &lt;email&gt;</code>.</p>}
    >
      <SignInForm options={options} error={sp.error ?? null} notice={notice} />
    </AuthFrame>
  );
}
