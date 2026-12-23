/** Test helper: proposes one slow crawl (delay argv[3] ms/page, default 400) and prints its action id. */
import * as repo from "@sitesense/database";
import { propose } from "@sitesense/autopilot";
const h = await repo.openDatabase();
const [ws] = await repo.listWorkspaces(h.db);
const owner = await repo.firstOwner(h.db, ws!.id);
const [p] = await repo.listProjects(h.db, ws!.id);
const url = `${process.argv[2]}?slow=${Date.now()}`;
const site = await repo.createWebsite(h.db, ws!.id, { projectId: p!.id, url, allowPrivateNetwork: true, crawlDelayMs: Number(process.argv[3] ?? 400), crawlMaxPages: 12 });
const a = await propose(h.db, { workspaceId: ws!.id, operation: "crawl.website", input: { websiteId: site.id }, trigger: "user", principal: { kind: "user", id: owner!.id, role: "owner" } });
console.log(a.id);
await h.close();
