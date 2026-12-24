"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { authClient, authError } from "@/lib/auth-client";
import { buttonClass, inputClass, labelClass, Panel } from "./ui";

interface PasskeyRow { id: string; name?: string | null; createdAt: string | Date }
interface AccountRow { id: string; providerId: string; accountId: string }

const Msg = ({ m }: { m: { ok: boolean; text: string } | null }) =>
  m ? <p role={m.ok ? "status" : "alert"} className={`mt-2 text-[13px] ${m.ok ? "text-ok" : "text-critical"}`}>{m.text}</p> : null;

/** Account security: passkeys, two-factor, linked Google/GitHub accounts, password and sessions. */
export function AccountSecurity({ hasPassword, twoFactorEnabled, providers }: { hasPassword: boolean; twoFactorEnabled: boolean; providers: { google: boolean; github: boolean } }) {
  const [passkeys, setPasskeys] = useState<PasskeyRow[]>([]);
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string } | null>>({});
  const say = (k: string, ok: boolean, text: string) => setMsg((m) => ({ ...m, [k]: { ok, text } }));
  const [tf, setTf] = useState<{ enabled: boolean; uri?: string; secret?: string; codes?: string[] }>({ enabled: twoFactorEnabled });

  const reload = useCallback(async () => {
    const [p, a] = await Promise.all([authClient.passkey.listUserPasskeys(), authClient.listAccounts()]);
    setPasskeys((p.data as PasskeyRow[] | null) ?? []);
    setAccounts((a.data as AccountRow[] | null) ?? []);
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  async function addPasskey(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim() || "Passkey";
    const r = await authClient.passkey.addPasskey({ name });
    if (r?.error) return say("pk", false, authError(r.error, "The passkey was not added (cancelled or not supported)."));
    say("pk", true, "Passkey added. You can now sign in with it.");
    await reload();
  }

  async function removePasskey(id: string) {
    const r = await authClient.passkey.deletePasskey({ id });
    if (r.error) return say("pk", false, authError(r.error));
    await reload();
  }

  async function enable2fa(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const password = String(new FormData(e.currentTarget).get("password") ?? "");
    const r = await authClient.twoFactor.enable({ password });
    if (r.error || !r.data) return say("2fa", false, authError(r.error, "Check your password."));
    const uri = (r.data as { totpURI: string }).totpURI;
    setTf({ enabled: false, uri, secret: new URL(uri).searchParams.get("secret") ?? undefined, codes: (r.data as { backupCodes: string[] }).backupCodes });
    say("2fa", true, "Add the key to your authenticator app, then enter a code to turn two-factor on.");
  }

  async function confirm2fa(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get("code") ?? "").replace(/\s+/g, "");
    const r = await authClient.twoFactor.verifyTotp({ code });
    if (r.error) return say("2fa", false, authError(r.error, "That code is not valid."));
    setTf((x) => ({ ...x, enabled: true, uri: undefined, secret: undefined }));
    say("2fa", true, "Two-factor is on. Keep the backup codes somewhere safe.");
  }

  async function disable2fa(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const r = await authClient.twoFactor.disable({ password: String(new FormData(e.currentTarget).get("password") ?? "") });
    if (r.error) return say("2fa", false, authError(r.error, "Check your password."));
    setTf({ enabled: false });
    say("2fa", true, "Two-factor is off.");
  }

  async function link(provider: "google" | "github") {
    const r = await authClient.linkSocial({ provider, callbackURL: "/app/account", errorCallbackURL: "/app/account?link=failed" });
    if (r.error) say("link", false, authError(r.error));
  }

  async function unlink(providerId: string) {
    const acc = accounts.find((a) => a.providerId === providerId);
    if (!acc) return;
    const r = await authClient.unlinkAccount({ accountId: acc.id });
    if (r.error) return say("link", false, authError(r.error, "Keep at least one way to sign in."));
    await reload();
  }

  async function changePassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const newPassword = String(fd.get("new") ?? "");
    if (newPassword.length < 10) return say("pw", false, "Use a password of at least 10 characters.");
    const r = await authClient.changePassword({ currentPassword: String(fd.get("current") ?? ""), newPassword, revokeOtherSessions: true });
    if (r.error) return say("pw", false, authError(r.error, "Check your current password."));
    e.currentTarget.reset();
    say("pw", true, "Password changed. Your other sessions were signed out.");
  }

  async function signOutOthers() {
    const r = await authClient.revokeOtherSessions();
    say("sessions", !r.error, r.error ? authError(r.error) : "Every other session was signed out.");
  }

  const linked = new Set(accounts.map((a) => a.providerId));
  const input = `${inputClass} h-9`;
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Panel title="Passkeys">
        <p className="mb-3 text-[13px] text-muted">Sign in with your device's screen lock or a security key instead of a password. A passkey needs your PIN or biometrics, so no extra code is asked.</p>
        <ul className="mb-3 space-y-1 text-[13px]">
          {passkeys.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2">
              <span>{p.name || "Passkey"} <span className="text-muted">added {new Date(p.createdAt).toLocaleDateString()}</span></span>
              <button type="button" className={buttonClass.danger} onClick={() => removePasskey(p.id)}>Remove</button>
            </li>
          ))}
          {!passkeys.length && <li className="text-muted">No passkeys yet.</li>}
        </ul>
        <form onSubmit={addPasskey} className="flex items-end gap-2">
          <div className="flex-1"><label htmlFor="pk-name" className={labelClass}>Name</label><input id="pk-name" name="name" className={input} placeholder="Laptop" /></div>
          <button className={`${buttonClass.primary} h-9`} type="submit">Add a passkey</button>
        </form>
        <Msg m={msg.pk ?? null} />
      </Panel>

      <Panel title="Two-factor authentication">
        <p className="mb-3 text-[13px] text-muted">After your password, ask for a code from an authenticator app. Applies to password sign-in; passkeys already need two factors, and Google or GitHub sign-in relies on that account's own protection.</p>
        {!hasPassword && <p className="text-[13px] text-muted">Set a password first (ask an administrator, or use a reset link) to turn on two-factor.</p>}
        {hasPassword && tf.enabled && (
          <form onSubmit={disable2fa} className="flex items-end gap-2">
            <div className="flex-1"><label htmlFor="tf-off" className={labelClass}>Password</label><input id="tf-off" name="password" type="password" autoComplete="current-password" required className={input} /></div>
            <button className={`${buttonClass.danger} h-9`} type="submit">Turn off</button>
          </form>
        )}
        {hasPassword && !tf.enabled && !tf.uri && (
          <form onSubmit={enable2fa} className="flex items-end gap-2">
            <div className="flex-1"><label htmlFor="tf-on" className={labelClass}>Password</label><input id="tf-on" name="password" type="password" autoComplete="current-password" required className={input} /></div>
            <button className={`${buttonClass.primary} h-9`} type="submit">Set up</button>
          </form>
        )}
        {tf.uri && (
          <div className="space-y-3 text-[13px]">
            <p>Key for your authenticator app (time-based, 6 digits):</p>
            <code className="block break-all rounded bg-raised p-2 font-mono text-[12px]">{tf.secret}</code>
            <p className="text-muted">Or open this link on the device with the app: <a className="break-all text-accent hover:underline" href={tf.uri}>otpauth link</a></p>
            <form onSubmit={confirm2fa} className="flex items-end gap-2">
              <div className="flex-1"><label htmlFor="tf-code" className={labelClass}>Code from the app</label><input id="tf-code" name="code" inputMode="numeric" autoComplete="one-time-code" required className={input} /></div>
              <button className={`${buttonClass.primary} h-9`} type="submit">Turn on</button>
            </form>
          </div>
        )}
        {tf.codes && (
          <div className="mt-3 text-[13px]">
            <p className="mb-1">Backup codes (each works once; shown only now):</p>
            <ul className="grid grid-cols-2 gap-1 font-mono text-[12px]">{tf.codes.map((c) => <li key={c}>{c}</li>)}</ul>
          </div>
        )}
        <Msg m={msg["2fa"] ?? null} />
      </Panel>

      {(providers.google || providers.github || linked.has("google") || linked.has("github")) && (
        <Panel title="Google and GitHub">
          <p className="mb-3 text-[13px] text-muted">Link an account whose verified email is the same as yours here, then use it to sign in.</p>
          <ul className="space-y-2 text-[13px]">
            {(["google", "github"] as const).filter((p) => providers[p] || linked.has(p)).map((p) => (
              <li key={p} className="flex items-center justify-between gap-2">
                <span>{p === "google" ? "Google" : "GitHub"}: {linked.has(p) ? <span className="text-ok">linked</span> : <span className="text-muted">not linked</span>}</span>
                {linked.has(p)
                  ? <button type="button" className={buttonClass.secondary} onClick={() => unlink(p)}>Unlink</button>
                  : providers[p] && <button type="button" className={buttonClass.secondary} onClick={() => link(p)}>Link</button>}
              </li>
            ))}
          </ul>
          <Msg m={msg.link ?? null} />
        </Panel>
      )}

      {hasPassword && (
        <Panel title="Password">
          <form onSubmit={changePassword} className="space-y-3">
            <div><label htmlFor="pw-cur" className={labelClass}>Current password</label><input id="pw-cur" name="current" type="password" autoComplete="current-password" required className={input} /></div>
            <div><label htmlFor="pw-new" className={labelClass}>New password (10+ characters)</label><input id="pw-new" name="new" type="password" autoComplete="new-password" required className={input} /></div>
            <button className={`${buttonClass.primary} h-9`} type="submit">Change password</button>
          </form>
          <Msg m={msg.pw ?? null} />
        </Panel>
      )}

      <Panel title="Sessions">
        <p className="mb-3 text-[13px] text-muted">Signed in somewhere you no longer use? End every session except this one.</p>
        <button type="button" className={buttonClass.secondary} onClick={signOutOthers}>Sign out other sessions</button>
        <Msg m={msg.sessions ?? null} />
      </Panel>
    </div>
  );
}
