/**
 * Which Next.js command the supervisor runs. SITESENSE_WEB_MODE=start (what `sitesense start` sets) needs
 * a production build: without .next/BUILD_ID it is refused, never silently replaced by `next dev` (a
 * development server in production: slow, unoptimised, and it compiles on request). Unset: `start`
 * when a build exists, else `dev` (running the entry point directly during development).
 */
export function webModeFor(envMode: string | undefined, buildExists: boolean): { mode: "dev" | "start" } | { error: string } {
  if (envMode === "dev") return { mode: "dev" };
  if (envMode === "start") {
    return buildExists ? { mode: "start" } : { error: "SITESENSE_WEB_MODE=start but there is no production build (apps/web/.next/BUILD_ID). Build it first: pnpm --filter @sitesense/web build (or use sitesense start --dev for development)." };
  }
  if (envMode) return { error: `SITESENSE_WEB_MODE must be "start" or "dev", not "${envMode}"` };
  return { mode: buildExists ? "start" : "dev" };
}
