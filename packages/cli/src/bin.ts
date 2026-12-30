#!/usr/bin/env node
/**
 * sitesense CLI. Every command here is implemented; run `sitesense help <command>`.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { randomToken, normalizeUrl, safeFetch } from "@sitesense/core";
import { parseRobots, parseSitemap, DEFAULT_USER_AGENT } from "@sitesense/crawling";
import * as repo from "@sitesense/database";
import { authConfigFromEnv, deriveAuthSecret } from "@sitesense/auth";
import { approve, propose, runOnce, scoreFinding, TERMINAL } from "@sitesense/autopilot";
import { toCsv } from "./csv";
import { envFilePath, loadEnvFileInto } from "./env-file";
import { startStdioServer } from "@sitesense/mcp";
import { ensurePluginsLoaded, generateSigningKey, hashPluginFiles, isolationSupport, loadPlugins, loadPolicy, readManifest, SIGNATURE_FILE, signPlugin, treeHash, unloadPlugins, verifyPlugin } from "@sitesense/plugins";

type Flags = Record<string, string | boolean>;
function parseArgs(argv: string[]): { cmd: string; args: string[]; flags: Flags } {
  const flags: Flags = {};
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else args.push(a);
  }
  return { cmd: args.shift() ?? "help", args, flags };
}

const HELP: Record<string, string> = {
  init: "sitesense init [--non-interactive --email E --password P --name N --org O --workspace W --url URL --allow-private]\n  Creates the data directory and secret key, migrates the database, creates the first administrator and workspace, and optionally connects a website.",
  doctor: "sitesense doctor\n  Validates Node version, secret key, database connectivity, migrations, data directory and queue health.",
  start: "sitesense start [--dev]\n  Starts the recovery supervisor, which starts and supervises the web app (and the worker when using PostgreSQL).",
  status: "sitesense status [--json]\n  Shows workspaces, websites, latest crawls, queue state and the recovery supervisor's last report.",
  crawl: "sitesense crawl <url> [--max-pages N] [--max-depth N] [--delay-ms N] [--allow-private] [--workspace ID]\n  Crawls and audits a website through AutoPilot (policy check, queue, execution, verification) and prints a summary.",
  audit: "sitesense audit [crawlId] [--severity S] [--json]\n  Prints audit findings for a crawl (default: most recent successful crawl).",
  scout: "sitesense scout <url> [--allow-private]\n  Discovery only: fetches robots.txt and sitemaps and reports what a crawl would start from. Writes nothing.",
  agents: "sitesense agents [list|approve <actionId>|history <actionId>]\n  Inspects AutoPilot actions and approves pending ones.",
  reports: "sitesense reports export --type findings|pages|duplicates|page-stats [--crawl ID] [--format csv|json] [--out FILE]\n  Exports stored data for a crawl.",
  users: "sitesense users reset-password <email> [--password P] | add <email> --role R [--workspace W] [--name N] [--password P] [--confirmed-email] | disable <email> | enable <email>\n  reset-password: sets a new password (prompts when --password is omitted) and signs out all of that user's sessions. add: adds a member to a workspace (creating the user when needed; there is no public sign-up); --confirmed-email lets them sign in with Google or GitHub under that address. disable: blocks sign-in and ends their sessions; enable undoes it.",
  backup: "sitesense backup <file>\n  Writes a logical backup (gzip JSON lines, all tables, with schema version). Works for embedded and PostgreSQL databases; stop SiteSense first when using the embedded database.",
  secrets: "sitesense secrets rotate [--dry-run] [--write-env] | secrets generate | secrets auth-secret\n  rotate: re-encrypts every stored credential from SITESENSE_SECRET_KEY to SITESENSE_NEW_SECRET_KEY in one transaction (stop SiteSense first). --dry-run only checks that everything decrypts. --write-env then replaces SITESENSE_SECRET_KEY in ./.env. generate: prints a new random key. auth-secret: prints the sign-in secret derived from SITESENSE_SECRET_KEY (for pinning BETTER_AUTH_SECRET before a rotation; --write-env does that itself).",
  mcp: "sitesense mcp\n  Runs the MCP server on stdio for one API key (SITESENSE_API_KEY). Tools are limited to the key's scopes; every call is audited; no tool can approve anything. With the embedded database, stop SiteSense first or use the HTTP endpoint /api/mcp instead.",
  plugins: "sitesense plugins list | keygen --out <private key file> | sign <dir> --key <private key file> | verify <dir> | hash <dir>\n  list: how each plugin in SITESENSE_PLUGIN_DIR would load under SITESENSE_PLUGIN_POLICY (trusted, isolated or refused, and why). keygen: writes a new ed25519 private key (mode 600) and prints its public key for the policy's trustedKeys. sign: writes sitesense-plugin.sig.json over every file of the plugin. verify: checks a plugin against the policy's trusted keys. hash: prints the tree hash to pin as plugins.<name>.sha256.",
  restore: "sitesense restore <file> [--force]\n  Restores a backup into an empty database (or replaces contents with --force). Refuses backups from a different schema version.",
};

const out = (s = "") => stdout.write(s + "\n");
const die = (msg: string, code = 1): never => {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
};

/** The env file this run reads (and that `init` and `secrets rotate --write-env` write to). */
let envFile = resolve(".env");

async function withDb<T>(fn: (h: repo.DbHandle) => Promise<T>): Promise<T> {
  let h: repo.DbHandle;
  try {
    h = await repo.openDatabase();
  } catch (e) {
    return die((e as Error).message);
  }
  try {
    const pending = await repo.pendingMigrations(h.db);
    if (pending.length) die(`Database has ${pending.length} pending migration(s). Run: sitesense init`);
    return await fn(h);
  } finally {
    await h.close();
  }
}

async function defaultContext(h: repo.DbHandle, flags: Flags) {
  const workspaces = await repo.listWorkspaces(h.db);
  const ws = flags.workspace ? workspaces.find((w) => w.id === flags.workspace || w.slug === flags.workspace) : workspaces[0];
  if (!ws) return die("No workspace found. Run: sitesense init");
  const owner = await repo.firstOwner(h.db, ws.id);
  if (!owner) return die("Workspace has no members");
  return { ws, principal: { kind: "user" as const, id: owner.userId, role: owner.role } };
}

// ---------------------------------------------------------------------------

async function cmdInit(flags: Flags) {
  const dataDir = resolve(process.env.SITESENSE_DATA_DIR ?? ".sitesense-data");
  mkdirSync(dataDir, { recursive: true });
  if (!process.env.SITESENSE_SECRET_KEY) {
    const key = randomToken(32);
    appendFileSync(envFile, `${existsSync(envFile) ? "\n" : ""}SITESENSE_SECRET_KEY=${key}\n`);
    process.env.SITESENSE_SECRET_KEY = key;
    out(`Generated SITESENSE_SECRET_KEY in ${envFile} (back it up: encrypted credentials cannot be recovered without it).`);
  }
  if (!process.env.DATABASE_URL?.trim() && process.env.SITESENSE_EMBEDDED_DB !== "1") {
    // Record the choice of the embedded database, so `sitesense start` (production mode) accepts a
    // missing DATABASE_URL on this install and nowhere else.
    appendFileSync(envFile, `${existsSync(envFile) ? "\n" : ""}SITESENSE_EMBEDDED_DB=1\n`);
    process.env.SITESENSE_EMBEDDED_DB = "1";
    out(`No DATABASE_URL: using the embedded database in ${resolve(process.env.SITESENSE_DATA_DIR ?? ".sitesense-data", "db")} (SITESENSE_EMBEDDED_DB=1 written to ${envFile}).`);
  }
  const h = await repo.openDatabase().catch((e: Error) => die(e.message));
  try {
    const applied = await repo.migrate(h.db);
    out(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database schema is up to date.");
    if ((await repo.userCount(h.db)) > 0) {
      out("An administrator already exists; skipping account creation.");
    } else {
      const interactive = !flags["non-interactive"] && stdin.isTTY;
      const rl = interactive ? createInterface({ input: stdin, output: stdout }) : null;
      const ask = async (flag: string, q: string, def?: string) => {
        if (typeof flags[flag] === "string") return flags[flag] as string;
        if (!rl) {
          if (def !== undefined) return def;
          return die(`--${flag} is required in non-interactive mode`);
        }
        return (await rl.question(`${q}${def ? ` [${def}]` : ""}: `)).trim() || def || "";
      };
      const email = await ask("email", "Administrator email");
      const name = await ask("name", "Administrator name", "Administrator");
      const password = await ask("password", "Password (min 10 characters)");
      const organization = await ask("org", "Organization name", "My Organization");
      const workspace = await ask("workspace", "Workspace name", "Main");
      const url = await ask("url", "Website to connect (optional, blank to skip)", "");
      rl?.close();
      if (!/^\S+@\S+\.\S+$/.test(email)) die("Invalid email");
      const b = await repo.bootstrap(h.db, { organization, workspace, email, name, password });
      const project = await repo.createProject(h.db, b.workspace.id, "Default project");
      out(`Created administrator ${email} and workspace "${workspace}" (${b.workspace.id}).`);
      if (url) {
        const n = normalizeUrl(url);
        if (!n) die(`Invalid URL ${url}`);
        await repo.createWebsite(h.db, b.workspace.id, { projectId: project.id, url: n!, allowPrivateNetwork: !!flags["allow-private"] });
        out(`Connected website ${n}. Run: sitesense crawl ${n}`);
      }
    }
  } finally {
    await h.close();
  }
  out("Next: sitesense doctor, then sitesense start");
}

async function cmdDoctor() {
  let failures = 0;
  const check = (ok: boolean, label: string, detail = "") => {
    if (!ok) failures++;
    out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` - ${detail}` : ""}`);
  };
  const major = Number(process.versions.node.split(".")[0]);
  check(major >= 22, "Node.js >= 22", process.versions.node);
  const key = process.env.SITESENSE_SECRET_KEY ?? "";
  check(key.length >= 32, "SITESENSE_SECRET_KEY set (>= 32 chars)", key ? `${key.length} chars` : "missing; run sitesense init");
  try {
    const a = authConfigFromEnv();
    const methods = ["password", "passkeys", ...(a.google ? ["Google"] : []), ...(a.github ? ["GitHub"] : [])];
    check(true, "Sign-in configuration", `${a.baseURL} (passkeys for ${a.rpID}); ${methods.join(", ")}; Turnstile ${a.turnstile ? "on" : "off"}; secret from ${a.secretSource === "derived" ? "SITESENSE_SECRET_KEY" : "BETTER_AUTH_SECRET"}`);
    if (!process.env.SITESENSE_PUBLIC_URL) out("WARN  SITESENSE_PUBLIC_URL is not set: sign-in assumes http://localhost:3000. Set it to the address people use (passkeys and Google/GitHub need it).");
  } catch (e) {
    check(false, "Sign-in configuration", (e as Error).message);
  }
  let url: string;
  try {
    url = repo.defaultDatabaseUrl();
  } catch (e) {
    url = "";
    check(false, "Database URL", (e as Error).message);
  }
  if (url) check(true, "Database URL", url.replace(/\/\/[^@]*@/, "//***@"));
  if (url) try {
    const h = await repo.openDatabase(url);
    try {
      const t0 = Date.now();
      await repo.ping(h.db);
      check(true, "Database reachable", `${Date.now() - t0} ms (${h.driver})`);
      if (h.driver === "pglite" && process.env.NODE_ENV === "production") out("WARN  The embedded database (PGlite) is in use in production: one process only, no separate workers, no replication. Use PostgreSQL (DATABASE_URL=postgres://...) unless this is intended.");
      const pending = await repo.pendingMigrations(h.db);
      check(pending.length === 0, "Migrations applied", pending.length ? `${pending.length} pending` : "up to date");
      check((await repo.userCount(h.db)) > 0, "Administrator exists");
      const q = await repo.queueStats(h.db);
      check(q.expiredLeases === 0, "Job queue healthy", JSON.stringify(q.byStatus) + (q.expiredLeases ? `, ${q.expiredLeases} expired leases (worker crashed?)` : ""));
      check((q.byStatus.dead ?? 0) === 0, "No dead-lettered jobs", `${q.byStatus.dead ?? 0} dead`);
    } finally {
      await h.close();
    }
  } catch (e) {
    check(false, "Database reachable", (e as Error).message);
  }
  const dataDir = resolve(process.env.SITESENSE_DATA_DIR ?? ".sitesense-data");
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(resolve(dataDir, ".write-test"), "ok");
    rmSync(resolve(dataDir, ".write-test"));
    check(true, "Data directory writable", dataDir);
  } catch (e) {
    check(false, "Data directory writable", (e as Error).message);
  }
  const rec = resolve(dataDir, "recovery", "status.json");
  if (existsSync(rec)) {
    const s = JSON.parse(readFileSync(rec, "utf8"));
    const age = Date.now() - Date.parse(s.updatedAt);
    check(age < 120_000, "Recovery supervisor reporting", `last report ${Math.round(age / 1000)}s ago`);
  } else out("INFO  Recovery supervisor has not run yet (starts with `sitesense start`).");
  out(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
  process.exitCode = failures ? 1 : 0;
}

async function cmdStatus(flags: Flags) {
  await withDb(async (h) => {
    const result: Record<string, unknown> = {};
    const wss = await repo.listWorkspaces(h.db);
    result.workspaces = await Promise.all(wss.map(async (w) => ({ id: w.id, name: w.name, autonomy: w.autonomy, summary: await repo.workspaceSummary(h.db, w.id), latestCrawls: (await repo.listCrawls(h.db, w.id, undefined, 5)).map((c) => ({ id: c.id, url: c.startUrl, status: c.status, pages: c.pagesCrawled, at: c.createdAt })) })));
    result.queue = await repo.queueStats(h.db);
    const rec = resolve(process.env.SITESENSE_DATA_DIR ?? ".sitesense-data", "recovery", "status.json");
    result.recovery = existsSync(rec) ? JSON.parse(readFileSync(rec, "utf8")) : { status: "not running" };
    if (flags.json) return out(JSON.stringify(result, null, 2));
    for (const w of result.workspaces as Array<{ name: string; autonomy: string; summary: Record<string, number>; latestCrawls: Array<{ id: string; url: string; status: string; pages: number }> }>) {
      out(`Workspace ${w.name} (autonomy: ${w.autonomy})`);
      out(`  ${Object.entries(w.summary).map(([k, v]) => `${k}=${v}`).join("  ")}`);
      for (const c of w.latestCrawls) out(`  crawl ${c.id.slice(0, 8)}  ${c.status.padEnd(9)} ${String(c.pages).padStart(5)} pages  ${c.url}`);
    }
    out(`Queue: ${JSON.stringify((result.queue as { byStatus: unknown }).byStatus)}`);
    out(`Recovery: ${JSON.stringify(result.recovery)}`);
  });
}

async function cmdCrawl(args: string[], flags: Flags) {
  const url = normalizeUrl(args[0] ?? "");
  if (!url) die("Usage: sitesense crawl <url>");
  await withDb(async (h) => {
    const { ws, principal } = await defaultContext(h, flags);
    let site = await repo.findWebsiteByUrl(h.db, ws.id, url!);
    if (!site) {
      const project = (await repo.listProjects(h.db, ws.id))[0] ?? (await repo.createProject(h.db, ws.id, "Default project"));
      site = await repo.createWebsite(h.db, ws.id, { projectId: project.id, url: url!, allowPrivateNetwork: !!flags["allow-private"] });
      out(`Connected new website ${url}`);
    }
    const patch: Record<string, unknown> = {};
    if (flags["max-pages"]) patch.crawlMaxPages = Number(flags["max-pages"]);
    if (flags["max-depth"]) patch.crawlMaxDepth = Number(flags["max-depth"]);
    if (flags["delay-ms"]) patch.crawlDelayMs = Number(flags["delay-ms"]);
    if (flags["allow-private"]) patch.allowPrivateNetwork = true;
    if (Object.keys(patch).length) {
      await repo.updateWebsite(h.db, ws.id, site.id, patch);
    }
    const action = await propose(h.db, { workspaceId: ws.id, projectId: site.projectId, operation: "crawl.website", input: { websiteId: site.id }, trigger: "cli", principal });
    out(`Action ${action.id}: ${action.status}`);
    if (action.status === "awaiting_approval") {
      await approve(h.db, ws.id, action.id, principal);
      out("Approved by CLI operator.");
    } else if (action.status !== "queued") {
      return die(`Not executed: ${JSON.stringify((action.authorization as { reasons?: string[] })?.reasons)}`);
    }
    const ac = new AbortController();
    process.once("SIGINT", () => {
      out("\nCancelling (progress is checkpointed)...");
      ac.abort();
    });
    const workerId = `cli-${process.pid}`;
    for (;;) {
      const a = (await repo.getAction(h.db, ws.id, action.id))!;
      if (TERMINAL.includes(a.status as never) || a.status === "failed") break;
      const r = await runOnce(h.db, workerId, 60_000, ac.signal);
      if (!r) {
        const job = (await repo.listJobs(h.db, ws.id, 5)).find((j) => (j.payload as { actionId?: string }).actionId === action.id);
        if (job?.status === "queued") {
          out(`Attempt failed; retrying after backoff (${job.lastError})`);
          await new Promise((res) => setTimeout(res, Math.max(0, job.runAt.getTime() - Date.now())));
        } else break;
      }
    }
    const a = (await repo.getAction(h.db, ws.id, action.id))!;
    const res = a.result as { crawlId?: string; pages?: number; verification?: { detail: string } } | null;
    out(`Result: ${a.status}${res?.verification ? ` (${res.verification.detail})` : ""}`);
    if (res?.crawlId) {
      const findings = await repo.listFindings(h.db, ws.id, res.crawlId);
      const sev = { critical: 0, high: 0, medium: 0, low: 0, info: 0 } as Record<string, number>;
      for (const f of findings.filter((x) => x.state !== "resolved")) sev[f.severity]!++;
      out(`Crawl ${res.crawlId}: ${res.pages} pages. Findings: ${Object.entries(sev).map(([k, v]) => `${k} ${v}`).join(", ")}`);
      const clusters = await repo.listClusters(h.db, ws.id, res.crawlId);
      out(`Duplicate clusters: ${clusters.length}`);
      out(`Details: sitesense audit ${res.crawlId}`);
    }
    if (a.status !== "succeeded") process.exitCode = 1;
  });
}

async function latestCrawlId(h: repo.DbHandle, wsId: string, given?: string) {
  if (given) return given;
  const c = (await repo.listCrawls(h.db, wsId, undefined, 20)).find((x) => x.status === "succeeded");
  return c?.id ?? die("No successful crawl yet. Run: sitesense crawl <url>");
}

async function cmdAudit(args: string[], flags: Flags) {
  await withDb(async (h) => {
    const { ws } = await defaultContext(h, flags);
    const crawlId = await latestCrawlId(h, ws.id, args[0]);
    const findings = await repo.listFindings(h.db, ws.id, crawlId, { severity: flags.severity as string | undefined });
    if (flags.json) return out(JSON.stringify(findings, null, 2));
    out(`Findings for crawl ${crawlId} (${findings.length}):`);
    for (const f of findings) {
      const s = scoreFinding(f);
      out(`[${f.severity.toUpperCase().padEnd(8)}] ${f.state.padEnd(10)} ${s.status === "scored" ? `p${String(s.value).padStart(3)}` : "p  ?"}  ${f.title}  (${f.checkId}, ${f.affectedUrls.length} URL${f.affectedUrls.length === 1 ? "" : "s"})`);
      if (flags.verbose) {
        out(`    ${f.affectedUrls.slice(0, 5).join("\n    ")}`);
        out(`    evidence: ${JSON.stringify(f.evidence).slice(0, 300)}`);
        out(`    fix: ${f.remediation}`);
      }
    }
  });
}

async function cmdScout(args: string[], flags: Flags) {
  const url = normalizeUrl(args[0] ?? "");
  if (!url) die("Usage: sitesense scout <url>");
  const origin = new URL(url!).origin;
  const opts = { allowPrivateNetwork: !!flags["allow-private"], headers: { "user-agent": DEFAULT_USER_AGENT } };
  const r = await safeFetch(`${origin}/robots.txt`, opts).catch((e: Error) => die(e.message));
  out(`robots.txt: HTTP ${r.response.status}`);
  const robots = r.response.ok ? parseRobots(await r.response.text()) : null;
  if (robots) {
    out(`  groups: ${robots.groups.length}, sitemaps declared: ${robots.sitemaps.length}`);
    for (const i of robots.issues) out(`  issue: ${i}`);
  }
  const maps = robots?.sitemaps.length ? robots.sitemaps : [`${origin}/sitemap.xml`];
  let total = 0;
  for (const m of maps.slice(0, 20)) {
    try {
      const s = await safeFetch(m, opts);
      if (!s.response.ok) {
        out(`sitemap ${m}: HTTP ${s.response.status}`);
        continue;
      }
      const p = parseSitemap(await s.response.text());
      total += p.kind === "urlset" ? p.entries.length : 0;
      out(`sitemap ${m}: ${p.kind}, ${p.entries.length} entries${p.errors.length ? `, errors: ${p.errors.join("; ")}` : ""}`);
    } catch (e) {
      out(`sitemap ${m}: ${(e as Error).message}`);
    }
  }
  out(`Discovered ${total} URLs from sitemaps. Nothing was stored.`);
}

async function cmdAgents(args: string[], flags: Flags) {
  await withDb(async (h) => {
    const { ws, principal } = await defaultContext(h, flags);
    const sub = args[0] ?? "list";
    if (sub === "approve") {
      if (!args[1]) die("Usage: sitesense agents approve <actionId>");
      await approve(h.db, ws.id, args[1]!, principal);
      return out(`Approved ${args[1]}. A running worker (sitesense start) will execute it.`);
    }
    if (sub === "history") {
      for (const e of await repo.actionEventsFor(h.db, ws.id, args[1] ?? die("Usage: sitesense agents history <actionId>"))) out(`${e.createdAt.toISOString()}  ${(e.fromStatus ?? "-").padEnd(17)} -> ${e.toStatus.padEnd(17)} ${e.message}`);
      return;
    }
    const actions = await repo.listActions(h.db, ws.id, { limit: 30 });
    if (flags.json) return out(JSON.stringify(actions, null, 2));
    out(`Workspace autonomy: ${ws.autonomy}`);
    for (const a of actions) out(`${a.id}  ${a.status.padEnd(17)} ${a.agent.padEnd(16)} ${a.actionType.padEnd(16)} ${a.trigger.padEnd(8)} ${a.updatedAt.toISOString()}`);
    if (!actions.length) out("No actions yet.");
  });
}

async function cmdReports(args: string[], flags: Flags) {
  if (args[0] !== "export") die(HELP.reports!);
  await withDb(async (h) => {
    const { ws } = await defaultContext(h, flags);
    const crawlId = await latestCrawlId(h, ws.id, flags.crawl as string | undefined);
    const type = (flags.type as string) ?? "findings";
    let rows: Array<Record<string, unknown>>;
    if (type === "findings") rows = (await repo.listFindings(h.db, ws.id, crawlId)).map((f) => ({ severity: f.severity, state: f.state, check: f.checkId, title: f.title, urls: f.affectedUrls.join(" "), evidence: JSON.stringify(f.evidence), remediation: f.remediation, source: "sitesense.crawler", certainty: "verified" }));
    else if (type === "pages") rows = (await repo.listPages(h.db, ws.id, crawlId, { limit: 500 })).rows as never;
    else if (type === "duplicates") rows = (await repo.listClusters(h.db, ws.id, crawlId)).map((c) => ({ kind: c.kind, similarity: c.maxSimilarity, canonicalCandidate: c.canonicalCandidate, reason: c.canonicalReason, urls: c.urls.join(" ") }));
    else if (type === "page-stats") rows = (await repo.listPageStats(h.db, ws.id, crawlId)) as never;
    else return die(`Unknown report type ${type}`);
    const body = flags.format === "json" ? JSON.stringify({ crawlId, generatedAt: new Date().toISOString(), type, rows }, null, 2) : toCsv(rows);
    if (flags.out) {
      writeFileSync(flags.out as string, body);
      out(`Wrote ${rows.length} rows to ${flags.out}`);
    } else stdout.write(body + "\n");
  });
}

async function readPassword(flags: Flags, prompt: string, required: boolean): Promise<string> {
  let password = typeof flags.password === "string" ? flags.password : "";
  if (!password && required) {
    if (!stdin.isTTY) die("--password is required when not running in a terminal");
    const rl = createInterface({ input: stdin, output: stdout });
    password = (await rl.question(prompt)).trim();
    rl.close();
  }
  if (password && password.length < 10) die("Password must be at least 10 characters.");
  return password;
}

async function cmdUsers(args: string[], flags: Flags) {
  const [sub, email] = args;
  const usage = "Usage: sitesense users reset-password|add|disable|enable <email> (see sitesense help users)";
  if (!sub || !email) die(usage);
  if (sub === "reset-password") {
    const password = await readPassword(flags, "New password (min 10 characters): ", true);
    return withDb(async (h) => {
      if (!(await repo.resetPassword(h.db, email!, password))) die(`No user with email ${email}`);
      out(`Password reset for ${email}. Existing sessions were signed out.`);
    });
  }
  if (sub === "disable" || sub === "enable") {
    return withDb(async (h) => {
      if (!(await repo.setUserDisabled(h.db, email!, sub === "disable"))) die(`No user with email ${email}`);
      out(sub === "disable" ? `Disabled ${email}: they cannot sign in, and their sessions were ended.` : `Enabled ${email}.`);
    });
  }
  if (sub === "add") {
    const role = String(flags.role ?? "");
    if (!["owner", "admin", "editor", "viewer"].includes(role)) die("--role must be owner, admin, editor or viewer");
    const password = await readPassword(flags, "", false);
    return withDb(async (h) => {
      const { ws } = await defaultContext(h, flags);
      const r = await repo.addMember(h.db, { workspaceId: ws.id, email: email!, name: typeof flags.name === "string" ? flags.name : undefined, role: role as "viewer", password: password || undefined }).catch((e: Error) => die(e.message));
      if (flags["confirmed-email"] && r.created) await repo.setEmailVerified(h.db, r.user.id, true);
      out(`${r.created ? "Created" : "Added existing user"} ${r.user.email} as ${role} in "${ws.name}".`);
      if (r.created && !password) out("No password set: they sign in with Google or GitHub under a confirmed address, an emailed link, or a password you set with `sitesense users reset-password`.");
    });
  }
  die(usage);
}

async function cmdSecrets(args: string[], flags: Flags) {
  const sub = args[0];
  if (sub === "generate") return out(randomToken(32));
  if (sub === "auth-secret") {
    // The sign-in secret derived from the current SITESENSE_SECRET_KEY (when BETTER_AUTH_SECRET is unset).
    if (process.env.BETTER_AUTH_SECRET) return out("BETTER_AUTH_SECRET is set; the sign-in secret does not depend on SITESENSE_SECRET_KEY.");
    return out(deriveAuthSecret(process.env.SITESENSE_SECRET_KEY ?? ""));
  }
  if (sub !== "rotate") die("Usage: sitesense secrets rotate [--dry-run] [--write-env] | sitesense secrets generate");
  for (const f of ["new-key", "key", "old-key"]) if (flags[f] !== undefined) die(`--${f} is not accepted: keys on the command line are visible to other users of this machine. Set SITESENSE_NEW_SECRET_KEY instead.`);
  const oldKey = process.env.SITESENSE_SECRET_KEY ?? "";
  const newKey = process.env.SITESENSE_NEW_SECRET_KEY ?? "";
  if (oldKey.length < 32) die("SITESENSE_SECRET_KEY (the current key) is missing or shorter than 32 characters.");
  if (!newKey) die("Set SITESENSE_NEW_SECRET_KEY to the new key (for example from `sitesense secrets generate`).");
  const dryRun = Boolean(flags["dry-run"]);
  // Sign-in (Better Auth) derives its secret from SITESENSE_SECRET_KEY unless BETTER_AUTH_SECRET is set.
  // Pin it to the current derived value, so rotating the credential key does not sign everyone out or
  // make stored two-factor secrets unreadable.
  const pinAuthSecret = !process.env.BETTER_AUTH_SECRET ? deriveAuthSecret(oldKey) : null;
  await withDb(async (h) => {
    let r: repo.RotationReport;
    try {
      r = await repo.rotateSecrets(h.db, oldKey, newKey, { dryRun });
    } catch (e) {
      if (e instanceof repo.SecretRotationError) {
        process.stderr.write(e.failures.map((f) => `  cannot decrypt ${f.table} ${f.id}\n`).join(""));
        process.stderr.write("Check that SITESENSE_SECRET_KEY is the key these credentials were saved with. Records that cannot be recovered must be removed and added again in the web app.\n");
      }
      return die((e as Error).message);
    }
    const what = `${r.webhookSecrets} webhook secret(s) and ${r.integrationCredentials} integration credential(s)`;
    if (dryRun) return out(`Dry run: ${what} decrypt with the current key. Nothing was changed.`);
    out(`Re-encrypted ${what} with the new key.`);
    if (flags["write-env"]) {
      const f = envFile;
      const lines = existsSync(f) ? readFileSync(f, "utf8").split(/\r?\n/) : [];
      const i = lines.findIndex((l) => /^\s*SITESENSE_SECRET_KEY\s*=/.test(l));
      if (i >= 0) lines[i] = `SITESENSE_SECRET_KEY=${newKey}`; else lines.push(`SITESENSE_SECRET_KEY=${newKey}`);
      if (pinAuthSecret) lines.push(`BETTER_AUTH_SECRET=${pinAuthSecret}`);
      writeFileSync(f, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
      out(`Updated SITESENSE_SECRET_KEY in ${f}.${pinAuthSecret ? " Added BETTER_AUTH_SECRET (the sign-in secret so far), so sessions and two-factor keep working." : ""}`);
    } else {
      out("Now set SITESENSE_SECRET_KEY to the new key wherever SiteSense reads it (.env, systemd, compose), then start SiteSense.");
      if (pinAuthSecret) out("Also set BETTER_AUTH_SECRET to the value printed by `sitesense secrets auth-secret` (run it with the OLD key) before switching keys; otherwise everyone is signed out and two-factor secrets cannot be read.");
    }
    out("Keep the old key until you have checked that deliveries work.");
  });
}

async function cmdPlugins(args: string[], flags: Flags) {
  const [sub, dir] = args;
  const needDir = () => dir ?? die(`Usage: sitesense plugins ${sub} <plugin folder>`);
  switch (sub) {
    case "keygen": {
      const file = typeof flags.out === "string" ? resolve(flags.out) : die("Usage: sitesense plugins keygen --out <private key file>");
      if (existsSync(file)) die(`${file} exists; choose another file (keys are never overwritten).`);
      const k = generateSigningKey();
      writeFileSync(file, k.privateKeyPem, { mode: 0o600, flag: "wx" });
      out(`Private key written to ${file} (keep it secret; it is not printed).`);
      out(`Public key (add to trustedKeys in the plugin policy): ${k.publicKey}`);
      return out(`Key id: ${k.keyId}`);
    }
    case "sign": {
      const d = resolve(needDir());
      const keyFile = typeof flags.key === "string" ? flags.key : die("Usage: sitesense plugins sign <dir> --key <private key file>");
      const m = await readManifest(d).catch((e: Error) => die(e.message));
      if (!m) die("The plugin has no sitesense-plugin.json; its name and version are signed from there.");
      const sig = await signPlugin(d, { name: m!.name, version: m!.version }, readFileSync(keyFile, "utf8")).catch((e: Error) => die(e.message));
      writeFileSync(resolve(d, SIGNATURE_FILE), JSON.stringify(sig, null, 2) + "\n");
      out(`Signed ${m!.name} ${m!.version}: ${Object.keys(sig.signed.files).length} file(s), key ${sig.keyId}, tree hash ${treeHash(sig.signed.files)}.`);
      return out(`Wrote ${resolve(d, SIGNATURE_FILE)}. Any later change to the folder invalidates it.`);
    }
    case "verify": {
      const d = resolve(needDir());
      const policy = await loadPolicy().catch((e: Error) => die(`plugin policy: ${e.message}`));
      const m = await readManifest(d).catch(() => null);
      const r = await verifyPlugin(d, policy.trustedKeys, m ? { name: m.name } : undefined);
      out(`${r.status}: ${r.reason}`);
      out(`tree hash: ${r.treeHash ?? "unavailable"}`);
      if (r.status !== "signed") process.exitCode = 1;
      return;
    }
    case "hash": {
      const d = resolve(needDir());
      return out(treeHash(await hashPluginFiles(d).catch((e: Error) => die(e.message))));
    }
    case "list": {
      const root = process.env.SITESENSE_PLUGIN_DIR ?? die("SITESENSE_PLUGIN_DIR is not set.");
      const policy = await loadPolicy().catch((e: Error) => die(`plugin policy: ${e.message}`));
      const sup = isolationSupport();
      out(`Node.js ${sup.node}: permission model ${sup.permissionFlag ? "yes" : "no"}, network denied natively ${sup.nativeNetworkDenial ? "yes" : "no"}. Policy: ${policy.source}.`);
      const list = await loadPlugins(root, { policy });
      unloadPlugins();
      if (flags.json) return out(JSON.stringify(list, null, 2));
      for (const p of list) {
        out(`${p.name} ${p.version}: ${p.decision ?? p.error}`);
        if (p.integrity) out(`  integrity: ${p.integrity.status}${p.integrity.keyId ? ` (key ${p.integrity.keyId})` : ""}, tree hash ${p.integrity.treeHash ?? "?"}`);
        if (p.checks.length) out(`  checks: ${p.checks.join(", ")}`);
      }
      return;
    }
    default:
      die(HELP.plugins!);
  }
}

async function cmdBackup(args: string[]) {
  const file = args[0] ?? die("Usage: sitesense backup <file>");
  await withDb(async (h) => {
    const r = await repo.backupDatabase(h.db, file);
    out(`Wrote ${r.rows} rows from ${r.tables} tables to ${file}`);
  });
}

async function cmdRestore(args: string[], flags: Flags) {
  const file = args[0] ?? die("Usage: sitesense restore <file> [--force]");
  const h = await repo.openDatabase().catch((e: Error) => die(e.message));
  try {
    await repo.migrate(h.db);
    const r = await repo.restoreDatabase(h.db, file, !!flags.force).catch((e: Error) => die(e.message));
    out(`Restored ${r.rows} rows from ${file}. Run: sitesense doctor`);
  } finally {
    await h.close();
  }
}

async function cmdStart(flags: Flags) {
  // The web app runs with NODE_ENV=production (next start): fail here, clearly, rather than in a restart loop.
  if (!flags.dev) {
    try {
      repo.defaultDatabaseUrl({ ...process.env, NODE_ENV: "production" });
    } catch (e) {
      return die((e as Error).message);
    }
  }
  const root = resolve(import.meta.dirname, "../../..");
  const child = spawn(process.execPath, ["--import", "tsx", resolve(root, "apps/recovery/src/index.ts")], { stdio: "inherit", env: { ...process.env, SITESENSE_WEB_MODE: flags.dev ? "dev" : "start" } });
  const stop = () => child.kill("SIGTERM");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Pass the supervisor's exit status on, so systemd's Restart=on-failure sees a failure.
  const code = await new Promise<number>((res) => child.on("exit", (c, signal) => res(c ?? (signal ? 1 : 0))));
  process.exitCode = code;
}

/** MCP on stdio: stdout carries the protocol only; messages for people go to stderr. */
async function cmdMcp() {
  const key = process.env.SITESENSE_API_KEY;
  if (!key) die("Set SITESENSE_API_KEY to a SiteSense API key (Settings, API keys).");
  const h = await repo.openDatabase().catch((e: Error) => die(e.message));
  if ((await repo.pendingMigrations(h.db)).length) die("Database has pending migrations. Run: sitesense init");
  await ensurePluginsLoaded();
  try {
    await startStdioServer(h.db, key!, { secretKey: process.env.SITESENSE_SECRET_KEY });
  } catch (e) {
    await h.close();
    die((e as Error).message);
  }
  process.stderr.write("SiteSense MCP server running on stdio.\n");
  process.stdin.on("end", () => { void h.close().finally(() => process.exit(0)); });
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  try {
    const file = envFilePath(flags["env-file"], process.env);
    envFile = file.path;
    loadEnvFileInto(file);
  } catch (e) {
    return die((e as Error).message);
  }
  if (flags.help || cmd === "help") {
    const topic = cmd === "help" ? args[0] : cmd;
    if (topic && HELP[topic]) return out(HELP[topic]);
    out("SiteSense by FoulFoxHacks - Observe. Discover. Adapt. Repair. Grow.\n\nUsage: sitesense <command> [options]\n");
    for (const [k, v] of Object.entries(HELP)) out(`  ${k.padEnd(9)} ${v.split("\n")[1]?.trim()}`);
    return out("\nGlobal option: --env-file <path> (or SITESENSE_ENV_FILE) reads variables from that file instead of ./.env; variables already set win.\nRun `sitesense help <command>` for details.");
  }
  switch (cmd) {
    case "init": return cmdInit(flags);
    case "doctor": return cmdDoctor();
    case "start": return cmdStart(flags);
    case "status": return cmdStatus(flags);
    case "crawl": return cmdCrawl(args, flags);
    case "audit": return cmdAudit(args, flags);
    case "scout": return cmdScout(args, flags);
    case "agents": return cmdAgents(args, flags);
    case "reports": return cmdReports(args, flags);
    case "users": return cmdUsers(args, flags);
    case "secrets": return cmdSecrets(args, flags);
    case "backup": return cmdBackup(args);
    case "restore": return cmdRestore(args, flags);
    case "mcp": return cmdMcp();
    case "plugins": return cmdPlugins(args, flags);
    default: die(`Unknown command '${cmd}'. Run: sitesense help`);
  }
}

main().catch((e) => die((e as Error).stack ?? String(e)));
