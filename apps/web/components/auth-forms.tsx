"use client";
import { useActionState, useState, type FormEvent } from "react";
import { setup, type AuthState } from "@/app/login/actions";
import { authClient, authError, oauthErrorMessage } from "@/lib/auth-client";
import { useTurnstile } from "./turnstile";
import { buttonClass, inputClass, labelClass } from "./ui";

function Field({ name, label, type = "text", autoComplete, required = true, defaultValue, inputMode }: { name: string; label: string; type?: string; autoComplete?: string; required?: boolean; defaultValue?: string; inputMode?: "numeric" | "text" }) {
  return (
    <div>
      <label htmlFor={name} className={labelClass}>{label}</label>
      <input id={name} name={name} type={type} autoComplete={autoComplete} required={required} defaultValue={defaultValue} inputMode={inputMode} className={`${inputClass} h-9`} />
    </div>
  );
}

export interface SignInOptions { google: boolean; github: boolean; turnstileSiteKey: string | null; email: boolean }

const go = (to = "/app") => window.location.assign(to);

export function SignInForm({ options, error, notice }: { options: SignInOptions; error: string | null; notice?: string | null }) {
  const captcha = useTurnstile(options.turnstileSiteKey);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(oauthErrorMessage(error));
  const [step, setStep] = useState<"password" | "totp" | "backup">("password");

  async function onPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    if (captcha.enabled && !captcha.token) return setMessage("Complete the human check first.");
    setBusy(true);
    setMessage(null);
    const { data, error: err } = await authClient.signIn.email(
      { email: String(fd.get("email") ?? "").trim(), password: String(fd.get("password") ?? "") },
      { headers: captcha.headers() },
    );
    captcha.reset();
    setBusy(false);
    if (err) return setMessage(authError(err));
    if ((data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) return setStep("totp");
    go();
  }

  async function onCode(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get("code") ?? "").replace(/\s+/g, "");
    setBusy(true);
    setMessage(null);
    const { error: err } = step === "totp" ? await authClient.twoFactor.verifyTotp({ code }) : await authClient.twoFactor.verifyBackupCode({ code });
    setBusy(false);
    if (err) return setMessage(authError(err, "That code is not valid."));
    go();
  }

  async function onPasskey() {
    setBusy(true);
    setMessage(null);
    const r = await authClient.signIn.passkey();
    setBusy(false);
    if (r?.error) return setMessage(authError(r.error, "Passkey sign-in did not work or was cancelled."));
    go();
  }

  async function onSocial(provider: "google" | "github") {
    setBusy(true);
    setMessage(null);
    const { error: err } = await authClient.signIn.social({ provider, callbackURL: "/app", errorCallbackURL: "/login" });
    if (err) {
      setBusy(false);
      setMessage(authError(err));
    }
  }

  if (step !== "password") {
    return (
      <form onSubmit={onCode} className="space-y-3">
        <p className="text-[13px] text-muted">{step === "totp" ? "Enter the 6-digit code from your authenticator app." : "Enter one of your backup codes. Each works once."}</p>
        <Field name="code" label={step === "totp" ? "Code" : "Backup code"} autoComplete="one-time-code" inputMode={step === "totp" ? "numeric" : "text"} />
        {message && <p role="alert" className="text-[13px] text-critical">{message}</p>}
        <button className={`${buttonClass.primary} h-9 w-full`} disabled={busy} type="submit">{busy ? "Checking…" : "Continue"}</button>
        <button type="button" className="text-[12px] text-accent hover:underline" onClick={() => setStep(step === "totp" ? "backup" : "totp")}>
          {step === "totp" ? "Use a backup code instead" : "Use the authenticator app instead"}
        </button>
      </form>
    );
  }

  return (
    <div className="space-y-4">
      {notice && <p role="status" className="text-[13px] text-ok">{notice}</p>}
      <form onSubmit={onPassword} className="space-y-3">
        <Field name="email" label="Email" type="email" autoComplete="username webauthn" />
        <Field name="password" label="Password" type="password" autoComplete="current-password" />
        {captcha.widget}
        {message && <p role="alert" className="text-[13px] text-critical">{message}</p>}
        <button className={`${buttonClass.primary} h-9 w-full`} disabled={busy} type="submit">{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <div className="space-y-2 border-t border-line pt-4">
        <button type="button" className={`${buttonClass.secondary} h-9 w-full`} disabled={busy} onClick={onPasskey}>Sign in with a passkey</button>
        {options.google && <button type="button" className={`${buttonClass.secondary} h-9 w-full`} disabled={busy} onClick={() => onSocial("google")}>Continue with Google</button>}
        {options.github && <button type="button" className={`${buttonClass.secondary} h-9 w-full`} disabled={busy} onClick={() => onSocial("github")}>Continue with GitHub</button>}
      </div>
    </div>
  );
}

export function ForgotPasswordForm({ turnstileSiteKey }: { turnstileSiteKey: string | null }) {
  const captcha = useTurnstile(turnstileSiteKey);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (captcha.enabled && !captcha.token) return setMessage({ ok: false, text: "Complete the human check first." });
    setBusy(true);
    const { error } = await authClient.requestPasswordReset({ email: String(new FormData(e.currentTarget).get("email") ?? "").trim(), redirectTo: "/reset-password" }, { headers: captcha.headers() });
    captcha.reset();
    setBusy(false);
    setMessage(error ? { ok: false, text: authError(error) } : { ok: true, text: "If that address belongs to an account, a reset link is on its way. It expires in one hour." });
  }
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <Field name="email" label="Email" type="email" autoComplete="username" />
      {captcha.widget}
      {message && <p role={message.ok ? "status" : "alert"} className={`text-[13px] ${message.ok ? "text-ok" : "text-critical"}`}>{message.text}</p>}
      <button className={`${buttonClass.primary} h-9 w-full`} disabled={busy} type="submit">{busy ? "Sending…" : "Send reset link"}</button>
    </form>
  );
}

export function ResetPasswordForm({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const newPassword = String(fd.get("password") ?? "");
    if (newPassword.length < 10) return setMessage("Use a password of at least 10 characters.");
    if (newPassword !== String(fd.get("confirm") ?? "")) return setMessage("The passwords don't match.");
    setBusy(true);
    const { error } = await authClient.resetPassword({ newPassword, token });
    setBusy(false);
    if (error) return setMessage(authError(error, "This link is invalid or has expired. Ask for a new one."));
    go("/login?reset=1");
  }
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <Field name="password" label="New password (10+ characters)" type="password" autoComplete="new-password" />
      <Field name="confirm" label="Confirm new password" type="password" autoComplete="new-password" />
      {message && <p role="alert" className="text-[13px] text-critical">{message}</p>}
      <button className={`${buttonClass.primary} h-9 w-full`} disabled={busy} type="submit">{busy ? "Saving…" : "Set new password"}</button>
    </form>
  );
}

export function SetupForm() {
  const [state, action, pending] = useActionState<AuthState, FormData>(setup, undefined);
  return (
    <form action={action} className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field name="name" label="Your name" autoComplete="name" defaultValue="Administrator" />
        <Field name="email" label="Email" type="email" autoComplete="username" />
        <Field name="password" label="Password (10+ characters)" type="password" autoComplete="new-password" />
        <Field name="confirm" label="Confirm password" type="password" autoComplete="new-password" />
        <Field name="org" label="Organization" defaultValue="My Organization" />
        <Field name="workspace" label="First workspace" defaultValue="Main" />
      </div>
      {state?.error && <p role="alert" className="text-[13px] text-critical">{state.error}</p>}
      <button className={`${buttonClass.primary} h-9 w-full`} disabled={pending} type="submit">{pending ? "Creating…" : "Create administrator"}</button>
    </form>
  );
}
