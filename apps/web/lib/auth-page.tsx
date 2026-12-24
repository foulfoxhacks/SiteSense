import Link from "next/link";
import type { ReactNode } from "react";

/** Frame shared by the sign-in pages; loads Turnstile's script with this request's CSP nonce when configured. */
export function AuthFrame({ title, children, footer, nonce, turnstile }: { title: string; children: ReactNode; footer?: ReactNode; nonce?: string; turnstile?: boolean }) {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      {turnstile && <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" nonce={nonce} async defer />}
      <div className="w-full max-w-sm">
        <Link href="/" className="mb-6 block text-[15px] font-semibold">SiteSense</Link>
        <div className="rounded-md border border-line bg-surface p-6">
          <h1 className="mb-4 text-[16px] font-semibold">{title}</h1>
          {children}
        </div>
        {footer && <div className="mt-4 space-y-2 text-[12px] text-muted">{footer}</div>}
      </div>
    </main>
  );
}
