/**
 * Smoke test for JavaScript rendering in an installed SiteSense (used by CI inside the Docker image
 * built with SITESENSE_RENDERING=1). Serves a small page on 127.0.0.1 whose heading, title and one
 * link exist only after its script runs, then crawls it through the real path: a website with
 * rendering on, AutoPilot `crawl.website`, the queue and a worker, on a throwaway in-memory database.
 *
 *   node --import tsx scripts/render-smoke.ts                 # rendering must work
 *   node --import tsx scripts/render-smoke.ts --expect-unavailable
 *       # an image without Chromium: rendering reports unavailable and the crawl still succeeds unrendered
 *
 * Prints one JSON line with the result; exit code 0 when every check passed.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as repo from "@sitesense/database";
import { propose, runOnce } from "@sitesense/autopilot";
import { rendererStatus } from "@sitesense/renderer";

// Local fixture servers on 127.0.0.1: this harness runs as a development instance (private-network opt-ins allowed).
process.env.SITESENSE_ALLOW_PRIVATE_NETWORK ??= "1";

const expectUnavailable = process.argv.includes("--expect-unavailable");
const page = (body: string) => `<!doctype html><html><head><title>Shell</title></head><body>${body}</body></html>`;
const routes: Record<string, [string, string]> = {
  "/robots.txt": ["text/plain", "User-agent: *\nAllow: /\n"],
  "/": ["text/html", page(`<h1>Loading</h1><div id="app"></div><script src="/app.js"></script>`)],
  "/app.js": ["text/javascript", `document.title = "Rendered by script"; document.querySelector("h1").textContent = "Rendered heading";
    document.getElementById("app").innerHTML = '<a href="/only-from-script">More</a>';`],
  "/only-from-script": ["text/html", page("<h1>Reached through a script-built link</h1><p>Body.</p>")],
};
const server = createServer((req, res) => {
  const r = routes[new URL(req.url ?? "/", "http://x").pathname];
  if (!r) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": r[0] }).end(r[1]);
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const checks: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);
const status = await rendererStatus();
const h = await repo.openDatabase("memory://");
try {
  await repo.migrate(h.db);
  const b = await repo.bootstrap(h.db, { organization: "Smoke", workspace: "Smoke", email: "smoke@example.test", name: "Smoke", password: "smoke test password" });
  const project = await repo.createProject(h.db, b.workspace.id, "Smoke");
  const site = await repo.createWebsite(h.db, b.workspace.id, { projectId: project.id, url: `${origin}/`, allowPrivateNetwork: true, crawlDelayMs: 0, crawlMaxPages: 10, renderJs: true, renderMaxPages: 5 });
  const action = await propose(h.db, { workspaceId: b.workspace.id, operation: "crawl.website", input: { websiteId: site.id }, trigger: "user", principal: { kind: "user", id: b.user.id, role: "owner" } });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (!(await runOnce(h.db, "render-smoke", 60_000))) {
      const a = await repo.getAction(h.db, b.workspace.id, action.id);
      if (a && ["succeeded", "failed", "cancelled", "unsupported", "rolled_back"].includes(a.status)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const done = (await repo.getAction(h.db, b.workspace.id, action.id))!;
  check("crawl action succeeded", done.status === "succeeded");
  const crawlId = (done.result as { crawlId?: string } | null)?.crawlId;
  const pages = crawlId ? (await repo.listPages(h.db, b.workspace.id, crawlId)).rows : [];
  const home = pages.find((p) => new URL(p.url).pathname === "/");
  const scriptOnly = pages.some((p) => new URL(p.url).pathname === "/only-from-script");
  if (expectUnavailable) {
    check("rendering reports unavailable", !status.available);
    check("home page crawled unrendered", home?.title === "Shell");
    check("script-only link not followed", !scriptOnly);
  } else {
    check("rendering available", status.available);
    check("home page title from the script", home?.title === "Rendered by script");
    check("script-only page crawled", scriptOnly);
  }
  process.stdout.write(JSON.stringify({ rendering: status, pages: pages.map((p) => [new URL(p.url).pathname, p.title]), checks }) + "\n");
} finally {
  await h.close();
  server.close();
}
const failed = checks.filter(([, ok]) => !ok);
for (const [name, ok] of checks) process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n`);
process.exit(failed.length ? 1 : 0);
