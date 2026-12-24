import Link from "next/link";
import { AuthFrame } from "@/lib/auth-page";
import { ResetPasswordForm } from "@/components/auth-forms";

export const metadata = { title: "Choose a new password" };

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  return (
    <AuthFrame title="Choose a new password" footer={<p><Link className="text-accent hover:underline" href="/login">Back to sign in</Link></p>}>
      {sp.token && !sp.error
        ? <ResetPasswordForm token={sp.token} />
        : <p className="text-[13px] text-critical">This reset link is invalid or has expired. <Link className="text-accent hover:underline" href="/forgot-password">Ask for a new one</Link>.</p>}
    </AuthFrame>
  );
}
