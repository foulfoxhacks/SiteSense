/**
 * With the single-process embedded database the web process also runs the job
 * worker (SITESENSE_EMBEDDED_WORKER=1). With PostgreSQL, run apps/worker instead.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.SITESENSE_EMBEDDED_WORKER === "1") {
    await import("./instrumentation-node");
  }
}
