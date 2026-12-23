"use client";
import { useActionState } from "react";
import { login, setup, type AuthState } from "@/app/login/actions";
import { buttonClass, inputClass, labelClass } from "./ui";

function Field({ name, label, type = "text", autoComplete, required = true, defaultValue }: { name: string; label: string; type?: string; autoComplete?: string; required?: boolean; defaultValue?: string }) {
  return (
    <div>
      <label htmlFor={name} className={labelClass}>{label}</label>
      <input id={name} name={name} type={type} autoComplete={autoComplete} required={required} defaultValue={defaultValue} className={`${inputClass} h-9`} />
    </div>
  );
}

export function LoginForm() {
  const [state, action, pending] = useActionState<AuthState, FormData>(login, undefined);
  return (
    <form action={action} className="space-y-3">
      <Field name="email" label="Email" type="email" autoComplete="username" />
      <Field name="password" label="Password" type="password" autoComplete="current-password" />
      {state?.error && <p role="alert" className="text-[13px] text-critical">{state.error}</p>}
      <button className={`${buttonClass.primary} h-9 w-full`} disabled={pending} type="submit">{pending ? "Signing in…" : "Sign in"}</button>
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
