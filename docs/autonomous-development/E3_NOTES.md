# Phase E3: remediation reliability and persistent previews

Branch `dev/e3-remediation`, from `75c2c54`. Written by the E3 side session for merging into the shared
memory docs (CURRENT_STATE, KNOWN_ISSUES, TECHNICAL_DECISIONS). Nothing here was deployed, no live site
was touched, and the default remediation budget (zero) is unchanged.

## What was built

### 1. Site-level verification after apply (`packages/autopilot/src/remediation.ts`, `packages/adapters/src/verify.ts`)

- **Neighbourhood scope.** Before writing, the apply job builds the change's neighbourhood (`buildSiteScope`) in priority order:
  - the home page and the changed pages;
  - canonical and hreflang targets and the link targets named by the ops;
  - the pages that link to the changed pages (from the latest succeeded crawl's `links`, via `repo.crawlNeighbours`);
  - pages sharing a title or description with a changed page (same crawl);
  - sitemap URLs, when a site file changes.
- **Scope limits.** The scope is same-origin only and capped by `SITESENSE_VERIFY_MAX_PAGES` (5–500, default 40); how many pages were left out is recorded.
- **Before state.** The scope is fetched and audited before writing (`fetchSiteState` + `siteAuditAsync`, the full audit minus `links.deep`). This "before state" is stored in `verification.siteBefore`, so a resumed job compares against the same baseline, and removed from the final verification.
- **After writing.** The same scope is fetched again and compared with `siteDiff`:
  - New findings at medium severity or above are regressions, split into `regressionsOnChanged` and `regressionsElsewhere`.
  - A duplicate group that only lost a member (`narrowed`) is reported, not counted.
  - Findings on pages the audit could not judge before (`revealed`) are reported, not counted.
- **On a regression:**
  - The adapter restores the snapshot, and the same scope is checked again (`verification.afterRollback {checked, clean, regressionsRemaining}`).
  - An adapter declaring `canRollback: false` (new optional field in `contract.ts`, additive; omitted means true) is marked **failed**. The evidence goes into the error and verification, audit action `remediation.rollback-unsupported`, and the change stays on the site.
- **Politeness and safety:**
  - Requests are sequential, at least `max(website crawl delay, robots Crawl-delay)` apart, capped at 10 s.
  - Pages robots.txt disallows are in scope but never fetched (the changed pages themselves are; see Known issues).
  - Every fetch goes through `safeFetch` (SSRF guard, `allowPrivateNetwork`).
  - If the live site cannot be read before writing, nothing is written, the budget is refunded, and the error says so.
- **Fencing (KNOWN_ISSUES 34, remediation part).** The apply job's bookkeeping writes go through `ctx.fenced` / `withJobLease` when the worker supplies it (`worker.ts` passes `fenced: ctx.fenced`). That covers the gate claim, budget consume and refund with the transition, the snapshot, and the verifying transition. A worker that lost its lease gets `LeaseLostError` and changes nothing.

### 2. Persistent Digital Twin previews (`packages/autopilot/src/twin.ts`, `packages/adapters/src/twin.ts`, migration `0020_persistent_previews`)

- **Storage.** Each preview is a row in the new `previews` table:
  - status: queued, building, ready, failed, expired, closed, unsupported;
  - kind; holder; host; `lease_until`; `generation` (fencing token); adoptions; dir; url; port; `content_hash`; `expires_at`; result.
- **Summary mirror.** `remediations.preview` remains the summary the app already showed. It is updated in the same transaction as each fenced write.
- **Build job (`remediation.preview`).** The job claims the row (generation + 1), removes a dead attempt's folder, copies, audits, applies, audits, hashes the copy and serves it. Every write is fenced on holder plus generation.
- **Preview keeper.** One keeper per worker, on a timer at 1/3 of `SITESENSE_PREVIEW_LEASE_MS` (default 30 s). Each tick:
  - renews the leases this worker holds;
  - stops serving any generation it no longer holds;
  - hands back previews it holds but does not serve (a restarted process with the same id);
  - expires previews past their limit and deletes their copies;
  - queues an adoption job (one per generation, by idempotency key) for each ready preview whose holder stopped renewing;
  - sweeps folders no active preview names, at start and every 60 s.
- **Adoption** (`claimPreviewForAdoption`: one winner per generation; the dead holder's url and dir are cleared in the same update):
  - **Same host, folder still there:** rename it and check the hash ("re-adopted").
  - **Otherwise:** copy the project again, check for conflicts, apply the edits and check the hash against the audited `content_hash` ("re-created").
  - **Any mismatch:** the preview fails with the reason, never a silently different copy.
  - The preview is served on the old port when it is free, for the remaining TTL. The summary records `takenOver {at, mode, by, sameAddress}`; audit action `remediation.preview-adopted`.
- **Clean up.**
  - A graceful stop closes this process's servers, deletes their copies and releases leases, so takeover is immediate.
  - The reaper marks a dead build job's preview failed.
  - Previews are excluded from backups (runtime state).

### 3. App and API (`apps/web`)

- **API.** `GET /api/v1/remediations/{id}` returns:
  - `verification.site` and `verification.afterRollback`, without `siteBefore`;
  - `previewState` from the previews table. Its `state` is one of: queued, building, ready, holder-lost, expired, failed, closed, unsupported. It also carries `url` (only while served and not expired), expiresAt, adoptions, generation, holderAlive, error and a plain description. No folders, hosts or worker ids are included.
  - The OpenAPI description is updated.
- **Change page.** The page has:
  - a "Preview state" line;
  - an "Other pages of the site" section under Verification: scope sentence with counts by reason and what was left out; new problems on the changed pages and on other pages, with URLs; narrowed groups; the recheck after rollback; the collapsible list of pages checked;
  - a notice when the adapter could not roll back;
  - History texts for the two new audit actions.
- **Accessibility.**
  - Section heading with `aria-labelledby`, lists, and text in words (state is never colour only).
  - URLs wrap (`break-all` / `break-words`).
- **Supporting changes.**
  - `lib/remediation-view.ts` holds the shared wording.
  - `components/remediation-verification.tsx` holds the sections.
  - `vitest.config.ts` now compiles JSX (`oxc: { jsx: { runtime: "automatic" } }`) so component tests can render with `react-dom/server`.

## Verification level

| Item | Level | Evidence |
|---|---|---|
| 1 Site-level verification | **Locally tested** (PGlite and local PostgreSQL), against local static sites behind a logging proxy | `tests/site-verification.test.ts` (11): linkers from the latest crawl, robots.txt-disallowed page never requested, page requests ≥ Crawl-delay apart, orphan elsewhere → rolled back + clean recheck, duplicate title → rolled back, noindex on a sitemap page → rolled back, narrowed duplicate group → applied, `canRollback: false` → failed with evidence and the change left in place, no crawl + cap → truncated, SSRF → nothing written and no request, stale lease → `LeaseLostError` and nothing changed; units for scope and diff. `tests/remediation.test.ts` 17/17. |
| 1 on real sites (WordPress, CDNs, caching) | **Not verified** | Only local static sites. The WordPress adapter has no rollback flag change; it still relies on its own restore. |
| 2 Persistent previews | **Locally tested** | `tests/previews-persistent.test.ts` (15, in-process, simulated kill) and `tests/previews-processes.test.ts` (real worker processes on local PostgreSQL 17: SIGKILL/TerminateProcess of the serving worker, takeover by a worker with another data folder ("re-created"), restarted victim sweeps its dead copy; passed 5/5 runs). `tests/twin.test.ts` updated. |
| 2 across two machines | **Simulated** | "Another host" is simulated by a different data folder on the same machine; the hostname is the same, so the cross-host branch is exercised through the folder check only. |
| 3 API | **Locally tested** | `apps/web/test/api.test.ts` (new test: site check returned, before-state and worker internals withheld, `holder-lost` state, url withheld after expiry, null when no preview). |
| 3 Page | **Locally tested (components), checked once in a browser** | `apps/web/test/remediation-view.test.ts` renders the sections to HTML and checks wording, headings and wrapping classes. A one-off script rendered the sections inside the app's `Panel` with the app's compiled Tailwind CSS in Playwright Chromium at 320×800: `scrollWidth` 320, no element past 320px. The full page was **not** run in `next dev` with a signed-in session. |

## Test counts (this Windows machine, Node 26.13.1)

- Baseline at `75c2c54`, clean worktree: typecheck exit 0; vitest **471 passed, 18 skipped** (489). The brief said 469; the difference is environment-specific (this machine), not from E3.
- Final: see "Final state" below.
- **Flaky under full-suite load on this machine, unrelated to E3:**
  - `tests/users-cli.test.ts` and `tests/plugins-cli.test.ts`: 120 s timeouts, then EBUSY on temp-folder removal.
  - Once, when the machine was also running PostgreSQL and Chromium: `tests/twin.test.ts` (timing), `tests/worker-entry.test.ts` and `apps/recovery/test/supervisor.test.ts`.
  - Each passes when its file is run alone (all 19 tests in those five files passed in isolation on the same snapshot).
  - The CLI tests need `ESBUILD_BINARY_PATH` exported; without it they fail with an esbuild ENOENT.

## Mutation checks

See "Final state" below. For each key guard, the guard was removed, the named test was seen failing, and the guard was restored.

## Changes outside the files E3 owns (merge notes for E5 and the shared docs)

- `packages/adapters/src/contract.ts`: `readonly canRollback?: boolean` (optional, additive).
- `packages/autopilot/src/worker.ts`:
  - `JobContext.workerId`;
  - the preview handler receives `{signal, workerId, fenced}`;
  - the apply handler receives `fenced`;
  - the reaper fails dead preview jobs' previews;
  - `runWorker` starts the preview keeper instead of the old `sweepTwins` call and stops it on exit.
- `packages/database`:
  - the `previews` table in `schema.ts`;
  - `previews.ts` (new, exported);
  - `remediation.ts` gains `latestSucceededCrawl` and `crawlNeighbours`;
  - `backup.ts` excludes `previews`;
  - migration `0020_persistent_previews` (the only migration this round).
- **Tests adjusted, not weakened:**
  - `tests/auth.test.ts` now lists migrations from 0019 on instead of expecting 0019 to be the last.
  - `tests/pg-verification.test.ts`: the 0019 seeder writes the password to `auth_accounts` (as 0019 expects) instead of the removed `password_hash` column.
  - `tests/remediation.test.ts`: the happy path's sitemap no longer lists `/about`, which that fixture's robots.txt blocks. The new site-level check correctly reports that as a real `sitemap.robots-blocked` regression.
  - `tests/twin.test.ts`: checks the preview record (failed, no holder) and that no copy is left.
- `vitest.config.ts`: JSX compile option (see above).
- No framework adapter and no edits to `registry.ts`, `nextjs.ts`, `wordpress.ts` or `static.ts`.

## KNOWN_ISSUES

- **30:** site-level regressions are now checked (scope-limited, see below). The other parts of 30 are unchanged: Next.js is verified on the project, WordPress only against a mock, caching may still trigger a rollback, and an interrupted job still needs a manual check.
- **31:** "Previews live in the worker process and end on restart" is fixed. Previews are database records that another worker re-adopts or re-creates. The static-only and Next.js source-level limits remain.
- **34:** remediation apply bookkeeping is now fenced. The rollback job and delivery bookkeeping are **not** yet on `ctx.fenced`.

## Known issues and limits

1. **The scope is a neighbourhood, not the whole site.** By default 40 pages; problems further away are not seen. The cap and what was left out are shown. A full crawl after a change remains the complete check.
2. **Linkers come from the latest succeeded crawl.** With no crawl, linkers and same-title pages are unknown, and the UI says so.
3. **Changed pages are fetched even if robots.txt disallows them.** A change cannot be verified otherwise. Neighbours that are disallowed are not fetched.
4. **Resume without a stored before state.** A job interrupted after writing but before storing `siteBefore` (not possible in the current order, but older rows) reports `site.status: "not-run"` with the reason.
5. **A regression that is not caused by the change but appears in the window** (for example, a concurrent edit by someone else) still rolls the change back. The recheck after rollback then reports "problems remain; they may not come from this change".
6. **Previews are served on the worker's host only (127.0.0.1).** After a takeover by a worker on another machine, the address changes and is reachable only there. `takenOver.sameAddress` says whether the port was kept.
7. **One host simulated as two.** Cross-machine adoption was tested with two data folders on one machine (see table).
8. **Takeover latency.** Up to one lease (default 30 s) plus a keeper tick after a hard kill. A graceful stop releases at once.
9. **`claimPreviewForAdoption` clears url and dir at claim time.** If the adopter also dies before serving, the next adopter re-creates the copy from the project; the first dead copy is removed by the sweep on its host.

## Next actions

- Move the rollback job and delivery bookkeeping onto `ctx.fenced` (rest of KNOWN_ISSUES 34).
- Run the full page in `next dev` with a seeded session and an axe check (only components and a 320px render were checked).
- Run `tests/previews-processes.test.ts` in CI on PostgreSQL (it is skipped without `SITESENSE_TEST_PG_URL`), and on two machines if a staging pair exists.
- Consider a full-site verification mode (a crawl job after apply) for sites where 40 pages is too little, with its own budget.
- Investigate the CLI test timeouts under load on Windows (they pre-date E3 but got more frequent as the suite grew).

## Final state

### Commits on `dev/e3-remediation` (not pushed, not merged)

| Commit | Change |
|---|---|
| `7015744` | Persistent Digital Twin previews |
| `a3cecb8` | Site-level verification after apply |
| `cb737bc` | App and API: site verification and preview state |
| `88240d4` | Real-process hard-kill test; the takeover claim clears the dead holder's address; stronger tests |
| (this file) | E3 notes |

### Full suite

Run on the final tree at `88240d4`, on PGlite, in a clean worktree:

- `pnpm typecheck` exit 0, and `tsc` for `apps/web` exit 0.
- vitest: **500 passed, 3 failed, 19 skipped** (522; 54 files).
  - The 3 failures are `tests/users-cli.test.ts` (2) and `tests/plugins-cli.test.ts` (1), each a 120 s timeout followed by EBUSY. Run alone on the same tree, both files pass (4/4).
  - They passed in the baseline full run. They time out under load on this machine; the suite now has about 30 more tests and several that start servers.
  - The one extra skip is `tests/previews-processes.test.ts` without `SITESENSE_TEST_PG_URL`.
- On local PostgreSQL 17 (`pnpm pg:server` with `SITESENSE_PG_BIN` on a short path), these files: **72/72 passed**.
  - `fabric-processes`, `pg-verification`, `previews-persistent`, `site-verification`, `remediation`.
  - `previews-processes` passed 5 of 5 separate runs.

### Mutation checks

All 13 guards: removing the guard made at least one test fail; the guard was restored afterwards.

| # | Guard (file) | Test that failed |
|---|---|---|
| M1 | generation fencing in `updatePreviewFenced` (`database/previews.ts`) | "a worker that lost its preview cannot write to it" (first survived; a stale-generation same-worker-id check was added) |
| M2 | adoption only after the lease lapsed (`claimPreviewForAdoption`) | same |
| M3 | re-created copy must hash to the audited content (`autopilot/twin.ts`) | "fails the takeover ... when the project changed" |
| M4 | sweep keeps copies named by active previews (`adapters/twin.ts`) | "sweeps copies that no active preview names and keeps the ones that do" (first survived; a copy another worker is building was added) |
| M5 | expiry leaves a live holder's preview alone (`expireDuePreviews`) | "leaves an expired preview to its live holder" |
| M6 | regressions on other pages count (`siteDiff`) | orphan → rollback; `canRollback: false`; diff unit (3 failed) |
| M7 | narrowed groups are not regressions | narrowed duplicate → applied; diff unit |
| M8 | robots.txt-disallowed neighbours not fetched (`fetchSiteState`) | clean change test |
| M9 | `canRollback === false` → failed with evidence, no restore | adapter that cannot roll back |
| M10 | bookkeeping writes fenced (`applyRemediationJob`) | lost lease changes nothing |
| M11 | unreadable before-state → nothing written | SSRF guard test |
| M12 | expired preview's address withheld (`remediation-view.ts`) | preview state unit |
| M13 | takeover claim clears the dead holder's url and dir | "a worker that lost its preview" (claim assertion) |
