# Remediation: changing a website, with approval, verification and rollback

SiteSense can make a small set of typed changes to a website you connect: page title, meta description, canonical URL, robots meta, JSON-LD structured data, image alt text, a link, robots.txt and sitemap.xml. It never writes anything else. See [adapters.md](adapters.md) for what each kind of site supports.

Open **Automation, Remediation** (`/app/remediation`).

## 1. Connect a website (owners and admins)

Choose the website, how it is built, and where SiteSense may write:

- **Static HTML folder** or **Next.js project**: a folder on the SiteSense server. It must be inside one of the allowed roots, `SITESENSE_ADAPTER_ROOTS` (separated by `;` on Windows and `:` elsewhere). The default is `<data dir>/sites`. SiteSense refuses any other folder, and any path inside the folder that leaves it, including through symbolic links or junctions.
- **WordPress**: first connect the site on Integrations with its URL and an Application Password (see adapters.md), then pick that connection here.

**Verify on the live site.** When this is on, SiteSense fetches and audits the changed pages at the website's URL after writing. If the pages do not show the change, it rolls back. Leave it on when the folder is what the website serves, or for WordPress. Turn it off for projects that must be rebuilt and deployed before the change is visible (Next.js); SiteSense then checks the change by reading the project back.

## 2. Propose a change

Under **Suggested from the latest audit**, SiteSense lists changes that would fix findings from the latest crawl, with values filled in where they follow from the evidence. You can also use **Propose a change**. People with write access can propose, and so can API keys with the `project.write` scope (`POST /api/v1/remediations`) and agents.

Proposing reads the site and stores a **plan**: the full content of every file or field before and after the change, and a **fingerprint** (SHA-256) of exactly that plan. Operations the site cannot take are listed under "Not included", with the reason.

## 3. Approve

Only owners and admins can approve (permission `remediation.approve`). **API keys and agents can never approve, whatever their scopes.** The approval records the fingerprint of the plan the reviewer saw. Before writing anything, the apply job checks under a database lock that:

- the stored plan still hashes to its fingerprint; a plan changed in any way is refused;
- there is an approval of that fingerprint, by a person who is still an owner or admin of the workspace, or by a policy rule that still exists.

If either check fails, nothing is written and the change is marked failed.

**Policies.** The default policy has no rule for `remediation.apply`, so every change waits for a person. An owner or admin can add an allow rule for `remediation.*` with maximum risk `medium` to let changes run without review. Remediations are rated medium risk. Deny rules, and the Observe autonomy level, refuse proposals outright.

**Budget.** The `remediations` budget, per day, is **0 by default**, so approved changes are refused until an admin sets a limit on Policies & budgets. A change that does not end applied gives its budget back.

## 4. Apply, verify, roll back

The job runs on the Execution Fabric, one change per website at a time:

1. **Snapshot**: the plan's "before" content is the snapshot. SiteSense first checks that every target still holds exactly that content. If anything changed since planning, nothing is written; propose the change again.
2. **Write**: all-or-nothing. If one write fails, the ones already made are reverted.
3. **Read back**: every target must hold exactly the planned content.
4. **Verify**: the adapter reads each changed page and checks that it shows the change (for example, the title equals the new title). With live verification, SiteSense also fetches the pages, robots.txt and sitemap.xml from the website, retrying a few times for caches, and audits the changed pages before and after. A new finding of medium severity or worse on those pages counts as a regression. Findings on pages the audit could not check before the change (noindex, or not an HTML page) are reported separately as existing problems, not regressions.
5. **Applied**, or **rolled back** automatically when verification fails. The page says what differed.

You can **cancel** a change before it runs, or while it runs; anything already written is put back. An applied change can be **rolled back** later by an owner or admin. The rollback writes only if the site still holds exactly what SiteSense wrote; otherwise it changes nothing and says so.

If the worker dies part-way, the next attempt sees what is on the site. If the site holds the full change, it verifies it. If it holds a partial change, it restores the previous content. If the job runs out of attempts, the change is marked interrupted and a critical notification asks you to check the site.

Every step is in the change's history and in the audit log (`remediation:<id>`).

## API

- `GET /api/v1/remediations` (scope `audit.read`): list, filter by `websiteId` and `status`. Snapshots are not included.
- `GET /api/v1/remediations/{id}` (scope `audit.read`): one change with its edits and approvals.
- `POST /api/v1/remediations` (scope `project.write`): body `{ "websiteId": "...", "ops": [ { "kind": "set-title", "path": "/", "value": "New title" } ], "findings": [], "title": "" }`. Returns the planned change. An identical open change returns the existing one.

There is no API to approve.

## Limits

- Next.js changes take effect only after you rebuild and deploy; SiteSense does not run builds.
- WordPress remediation has been verified only against a local mock of the REST API (it needs a real site URL and an Application Password).
- Live verification audits only the changed pages, not the whole site. Site-wide checks such as orphan pages and duplicate titles are not part of the regression check.
