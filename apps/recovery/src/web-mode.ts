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

/**
 * Longest startup grace for the web process: SITESENSE_STARTUP_GRACE_MS (5 s to 15 min) when set and valid,
 * otherwise 180 s for `next dev` (compiles on first request) and 120 s for `next start`. The supervisor ends
 * the grace at the first passing probe, so a long limit only matters on a slow or memory-starved host.
 */
export function startupGraceMs(envValue: string | undefined, mode: "dev" | "start"): number {
  const n = Number(envValue);
  if (envValue !== undefined && envValue.trim() !== "" && Number.isFinite(n) && n >= 5_000 && n <= 15 * 60_000) return Math.round(n);
  return mode === "dev" ? 180_000 : 120_000;
}
