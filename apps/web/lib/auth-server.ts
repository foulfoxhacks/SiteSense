import "server-only";
import { nextCookies } from "better-auth/next-js";
import { authConfigFromEnv, createAuth, createSmtpMailer, type Auth, type AuthConfig } from "@sitesense/auth";
import { createLogger } from "@sitesense/core";
import { db } from "./db";

const log = createLogger({ component: "auth" });
const g = globalThis as unknown as { __sitesenseAuth?: Promise<{ auth: Auth; config: AuthConfig }> };

/** One Better Auth instance per server process, on the process's database handle (lib/db.ts). */
export function getAuthContext(): Promise<{ auth: Auth; config: AuthConfig }> {
  g.__sitesenseAuth ??= (async () => {
    const d = await db();
    const config = authConfigFromEnv();
    const secretKey = process.env.SITESENSE_SECRET_KEY ?? "";
    const auth = createAuth({
      db: d,
      config,
      mailer: secretKey ? createSmtpMailer(d, { secretKey, log: (m, x) => log.warn(m, x) }) : undefined,
      // Lets server actions that call auth.api set and clear cookies. Must be the last plugin.
      plugins: [nextCookies()],
      log: (m, x) => log.warn(m, x),
    });
    return { auth, config };
  })().catch((e) => {
    g.__sitesenseAuth = undefined;
    throw e;
  });
  return g.__sitesenseAuth;
}

export async function getAuth(): Promise<Auth> {
  return (await getAuthContext()).auth;
}

/** What the sign-in pages may offer: only configured methods are shown. */
export async function signInOptions() {
  const { config } = await getAuthContext();
  const secretKey = process.env.SITESENSE_SECRET_KEY ?? "";
  const emailReady = secretKey ? await createSmtpMailer(await db(), { secretKey }).configured() : false;
  return {
    google: !!config.google,
    github: !!config.github,
    turnstileSiteKey: config.turnstile?.siteKey ?? null,
    email: emailReady,
  };
}
