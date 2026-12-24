import Link from "next/link";
import { headers } from "next/headers";
import { signInOptions } from "@/lib/auth-server";
import { AuthFrame } from "@/lib/auth-page";
import { ForgotPasswordForm } from "@/components/auth-forms";

export const metadata = { title: "Reset your password" };

export default async function ForgotPasswordPage() {
  const options = await signInOptions();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <AuthFrame title="Reset your password" nonce={nonce} turnstile={!!options.turnstileSiteKey} footer={<p><Link className="text-accent hover:underline" href="/login">Back to sign in</Link></p>}>
      {options.email
        ? <ForgotPasswordForm turnstileSiteKey={options.turnstileSiteKey} />
        : <p className="text-[13px] text-muted">Email is not set up on this server (Settings &gt; Email), so reset links cannot be sent. Ask an administrator to run <code className="font-mono">sitesense users reset-password &lt;email&gt;</code>.</p>}
    </AuthFrame>
  );
}
