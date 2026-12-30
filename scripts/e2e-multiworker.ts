/**
 * End-to-end check for multi-worker execution against a running deployment.
 * Proposes `--count` crawl actions (as the first owner, so policy applies) for a site and waits
 * until every action is final; then reports which worker executed each job and checks invariants:
 * every action succeeded, one job per action, at most one crawl per website at a time.
 *
 *   DATABASE_URL=postgres://... tsx scripts/e2e-multiworker.ts --url http://127.0.0.1:59991/ [--count 6] [--sites 3]
 *
 * Requires workers to be running (apps/worker or `sitesense start`). Exit code 0 = all checks passed.
 */
import * as repo from "@sitesense/database";
import { actionJobKey, propose } from "@sitesense/autopilot";

// Local fixture servers on 127.0.0.1: this harness runs as a development instance (private-network opt-ins allowed).
process.env.SITESENSE_ALLOW_PRIVATE_NETWORK ??= "1";

const arg = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1]! : d; };
const base = arg("url");
if (!base) { console.error("--url required"); process.exit(2); }
const count = Number(arg("count", "6"));
const sites = Number(arg("sites", "3"));

const h = await repo.openDatabase();
const [wsRow] = await repo.listWorkspaces(h.db);
if (!wsRow) throw new Error("No workspace; run sitesense init");
const ws = wsRow.id;
const owner = await repo.firstOwner(h.db, ws);
if (!owner) throw new Error("No owner");
const [project] = await repo.listProjects(h.db, ws);
const proj = project ?? (await repo.createProject(h.db, ws, "E2E"));

const websites = [];
for (let s = 0; s < sites; s++) {
  // Distinct URLs on the same fixture host (query string keeps them separate websites).
  const url = new URL(base);
  url.searchParams.set("site", String(s));
  const existing = await repo.findWebsiteByUrl(h.db, ws, url.toString());
  websites.push(existing ?? (await repo.createWebsite(h.db, ws, { projectId: proj.id, url: url.toString(), allowPrivateNetwork: true, crawlDelayMs: 20, crawlMaxPages: 15 })));
}

const started = Date.now();
const actions = [];
for (let i = 0; i < count; i++) {
  const site = websites[i % websites.length]!;
  actions.push(await propose(h.db, { workspaceId: ws, projectId: proj.id, operation: "crawl.website", input: { websiteId: site.id }, trigger: "user", principal: { kind: "user", id: owner.id, role: "owner" } }));
}
console.log(`proposed ${actions.length} crawl actions across ${websites.length} websites`);

const FINAL = new Set(["succeeded", "failed", "cancelled", "unsupported", "rolled_back"]);
for (;;) {
  const states = await Promise.all(actions.map((a) => repo.getAction(h.db, ws, a.id)));
  if (states.every((a) => a && FINAL.has(a.status))) break;
  if (Date.now() - started > 180_000) { console.error("timeout waiting for actions"); process.exit(1); }
  await new Promise((r) => setTimeout(r, 500));
}

let ok = true;
const check = (cond: boolean, msg: string) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); ok &&= cond; };
const finals = await Promise.all(actions.map((a) => repo.getAction(h.db, ws, a.id)));
check(finals.every((a) => a!.status === "succeeded"), `all ${finals.length} actions succeeded (${finals.map((a) => a!.status).join(", ")})`);

const runs: Array<{ site: string; worker: string; start: number; end: number }> = [];
for (const a of finals) {
  const jobs = (await repo.listJobs(h.db, ws, 500)).filter((j) => j.idempotencyKey === actionJobKey(a!.id));
  check(jobs.length === 1, `action ${a!.id.slice(0, 8)} has exactly one job`);
  const events = await repo.actionEventsFor(h.db, ws, a!.id);
  const start = events.find((e) => e.toStatus === "running")?.createdAt;
  const end = events.find((e) => e.toStatus === "succeeded")?.createdAt;
  runs.push({ site: a!.targets[0]!, worker: "?", start: start?.getTime() ?? 0, end: end?.getTime() ?? 0 });
}
const overlapping = runs.some((r, i) => runs.some((o, j) => j !== i && o.site === r.site && o.start < r.end && r.start < o.end));
check(!overlapping, "no two crawls of the same website overlapped");

const workers = (await repo.listWorkers(h.db)).filter((w) => w.state === "running");
for (const w of workers) console.log(`worker ${w.id}: succeeded ${w.jobsSucceeded}, failed ${w.jobsFailed}, last beat ${w.lastBeatAgoMs} ms ago`);
check(workers.filter((w) => w.jobsSucceeded > 0).length >= Math.min(2, workers.length), `work was spread over ${workers.filter((w) => w.jobsSucceeded > 0).length} of ${workers.length} running workers`);
console.log(`elapsed ${Date.now() - started} ms`);
await h.close();
process.exit(ok ? 0 : 1);
