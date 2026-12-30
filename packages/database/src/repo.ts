/**
 * Repository layer. Every function that touches tenant data takes workspaceId
 * and filters on it, so a caller holding one workspace's id can never read or
 * change another's rows (covered by tests/workspace-isolation.test.ts).
 */
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { decryptSecret, encryptSecret, eventMatches, hashPassword, randomToken, sha256, verifyPassword } from "@sitesense/core";
import { queueChatDeliveries } from "./growth";
import { roleHas, type BudgetKind, type BudgetState, type Permission, type PolicyRule, type Role } from "@sitesense/policies";
import type { Db } from "./client";
import * as t from "./schema";

export type Row<T extends { $inferSelect: unknown }> = T["$inferSelect"];

// ---------------------------------------------------------------------------
// Bootstrap, users, sessions
// ---------------------------------------------------------------------------

export const DEFAULT_BUDGETS: Array<{ kind: BudgetKind; limit: number }> = [
  { kind: "crawl_pages", limit: 5000 },
  { kind: "ai_tokens", limit: 0 },
  { kind: "ai_cost_cents", limit: 0 },
  { kind: "api_calls", limit: 10000 },
  { kind: "publish_posts", limit: 0 },
  { kind: "experiments", limit: 2 },
  { kind: "render_pages", limit: 1000 },
  { kind: "remediations", limit: 0 },
];

export async function bootstrap(db: Db, input: { organization: string; workspace: string; email: string; name: string; password: string }) {
  return db.transaction(async (tx) => {
    const [org] = await tx.insert(t.organizations).values({ name: input.organization }).returning();
    const [user] = await tx.insert(t.users).values({ email: input.email.trim().toLowerCase(), name: input.name }).returning();
    await tx.insert(t.authAccounts).values({ userId: user!.id, providerId: "credential", accountId: user!.id, password: hashPassword(input.password) });
    const slug = input.workspace.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace";
    const [workspace] = await tx.insert(t.workspaces).values({ organizationId: org!.id, name: input.workspace, slug: `${slug}-${randomToken(3).toLowerCase()}` }).returning();
    await tx.insert(t.memberships).values({ workspaceId: workspace!.id, userId: user!.id, role: "owner" });
    await tx.insert(t.resourceBudgets).values(DEFAULT_BUDGETS.map((b) => ({ workspaceId: workspace!.id, ...b })));
    // Default: deterministic crawls and audits may run autonomously at low risk; everything else needs approval.
    await tx.insert(t.policyRules).values([
      { workspaceId: workspace!.id, actionType: "crawl.*", effect: "allow", maxRisk: "low", description: "Scheduled crawls of connected websites" },
      { workspaceId: workspace!.id, actionType: "audit.*", effect: "allow", maxRisk: "low", description: "Deterministic audits and analysis" },
      { workspaceId: workspace!.id, actionType: "gsc.sync", effect: "allow", maxRisk: "low", description: "Scheduled Search Console syncs (read-only)" },
      { workspaceId: workspace!.id, actionType: "github.collect", effect: "allow", maxRisk: "low", description: "Daily GitHub repository readings (read-only)" },
    ]);
    await tx.insert(t.auditEvents).values({ workspaceId: workspace!.id, actorKind: "system", actorId: "bootstrap", action: "workspace.create", target: workspace!.id });
    return { organization: org!, user: user!, workspace: workspace! };
  });
}

export async function userCount(db: Db): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(t.users);
  return r?.n ?? 0;
}

/** Hash used to spend the same work when no user matches, so timing does not reveal which emails exist. */
const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA$" + "A".repeat(86);

export async function findUserByEmail(db: Db, email: string) {
  const [u] = await db.select().from(t.users).where(sql`lower(${t.users.email}) = lower(${email.trim()})`);
  return u ?? null;
}

export async function getUser(db: Db, id: string) {
  const [u] = await db.select().from(t.users).where(eq(t.users.id, id));
  return u ?? null;
}

/** Whether the user has a password, and whether two-factor is on (Account security page). */
export async function signInMethodsOf(db: Db, userId: string) {
  const u = await getUser(db, userId);
  const [acc] = await db.select({ id: t.authAccounts.id }).from(t.authAccounts)
    .where(and(eq(t.authAccounts.userId, userId), eq(t.authAccounts.providerId, "credential"), sql`${t.authAccounts.password} IS NOT NULL`));
  return { hasPassword: !!acc, twoFactorEnabled: !!u?.twoFactorEnabled, emailVerified: !!u?.emailVerified };
}

/** Marks a user's email as confirmed by an administrator (lets Google/GitHub sign in that user). */
export async function setEmailVerified(db: Db, userId: string, verified: boolean) {
  await db.update(t.users).set({ emailVerified: verified, updatedAt: new Date() }).where(eq(t.users.id, userId));
}

/**
 * Checks an email and password against the stored credential (auth_accounts, provider "credential").
 * The web app signs in through Better Auth; this is for the CLI and tests, and it uses the same hash
 * format, so both agree on every password.
 */
export async function authenticate(db: Db, email: string, password: string) {
  const u = await findUserByEmail(db, email);
  const [acc] = u ? await db.select().from(t.authAccounts).where(and(eq(t.authAccounts.userId, u.id), eq(t.authAccounts.providerId, "credential"))) : [];
  if (!u || !acc?.password) {
    verifyPassword(password, DUMMY_HASH);
    return null;
  }
  if (u.disabled || !verifyPassword(password, acc.password)) return null;
  return u;
}

/** Ends every session of a user (password reset, disabling, removal). Returns how many ended. */
export async function revokeUserSessions(db: Db, userId: string): Promise<number> {
  const r = await db.delete(t.authSessions).where(eq(t.authSessions.userId, userId)).returning({ id: t.authSessions.id });
  return r.length;
}

/** Sets a new password and ends every session of that user. Returns false when no user has that email. */
export async function resetPassword(db: Db, email: string, password: string) {
  const hash = hashPassword(password);
  const u = await findUserByEmail(db, email);
  if (!u) return false;
  await db.transaction(async (tx) => {
    const [acc] = await tx.select({ id: t.authAccounts.id }).from(t.authAccounts).where(and(eq(t.authAccounts.userId, u.id), eq(t.authAccounts.providerId, "credential")));
    if (acc) await tx.update(t.authAccounts).set({ password: hash, updatedAt: new Date() }).where(eq(t.authAccounts.id, acc.id));
    else await tx.insert(t.authAccounts).values({ userId: u.id, providerId: "credential", accountId: u.id, password: hash });
    await tx.delete(t.authSessions).where(eq(t.authSessions.userId, u.id));
  });
  return true;
}

/** Disables or re-enables a user. Disabling ends their sessions; Better Auth refuses new ones (packages/auth). */
export async function setUserDisabled(db: Db, email: string, disabled: boolean) {
  const u = await findUserByEmail(db, email);
  if (!u) return false;
  await db.update(t.users).set({ disabled, updatedAt: new Date() }).where(eq(t.users.id, u.id));
  if (disabled) {
    await revokeUserSessions(db, u.id);
    await revokeKeysCreatedBy(db, u.id);
  }
  return true;
}

/**
 * Adds a user to a workspace with a role (an administrator's invitation). Creates the user when no
 * account has that email, without a password unless one is given: the person then signs in with
 * Google or GitHub under that verified email, a passkey added later, a reset link (when email is set
 * up) or a password an administrator sets with `sitesense users reset-password`.
 * There is no open self-registration: this, /setup and `sitesense init` are the only ways users appear.
 */
export async function addMember(db: Db, input: { workspaceId: string; email: string; name?: string; role: Role; password?: string; invitedBy?: string }) {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address");
  if (input.password !== undefined) hashPassword(input.password); // validates the length before writing anything
  return db.transaction(async (tx) => {
    let [user] = await tx.select().from(t.users).where(sql`lower(${t.users.email}) = ${email}`);
    const created = !user;
    if (!user) {
      [user] = await tx.insert(t.users).values({ email, name: input.name?.trim() || email.split("@")[0]! }).returning();
      if (input.password !== undefined) await tx.insert(t.authAccounts).values({ userId: user!.id, providerId: "credential", accountId: user!.id, password: hashPassword(input.password) });
    }
    const [existing] = await tx.select().from(t.memberships).where(and(eq(t.memberships.workspaceId, input.workspaceId), eq(t.memberships.userId, user!.id)));
    if (existing) throw new Error(`${email} is already a member of this workspace`);
    await tx.insert(t.memberships).values({ workspaceId: input.workspaceId, userId: user!.id, role: input.role });
    await tx.insert(t.auditEvents).values({ workspaceId: input.workspaceId, actorKind: input.invitedBy ? "user" : "system", actorId: input.invitedBy ?? "cli", action: "member.add", target: user!.id, data: { role: input.role, createdUser: created } });
    return { user: user!, created };
  });
}

/** Members of a workspace with their sign-in methods (for the Members page). */
export async function listMembers(db: Db, workspaceId: string) {
  const rows = await db
    .select({ id: t.users.id, email: t.users.email, name: t.users.name, disabled: t.users.disabled, twoFactorEnabled: t.users.twoFactorEnabled, role: t.memberships.role, since: t.memberships.createdAt })
    .from(t.memberships).innerJoin(t.users, eq(t.users.id, t.memberships.userId))
    .where(eq(t.memberships.workspaceId, workspaceId)).orderBy(asc(t.users.email));
  if (!rows.length) return [];
  const accounts = await db.select({ userId: t.authAccounts.userId, providerId: t.authAccounts.providerId, hasPassword: sql<boolean>`${t.authAccounts.password} IS NOT NULL` })
    .from(t.authAccounts).where(inArray(t.authAccounts.userId, rows.map((r) => r.id)));
  const passkeys = await db.select({ userId: t.authPasskeys.userId, n: sql<number>`count(*)::int` }).from(t.authPasskeys)
    .where(inArray(t.authPasskeys.userId, rows.map((r) => r.id))).groupBy(t.authPasskeys.userId);
  return rows.map((r) => ({
    ...r,
    methods: [
      ...accounts.filter((a) => a.userId === r.id && (a.providerId !== "credential" || a.hasPassword)).map((a) => (a.providerId === "credential" ? "password" : a.providerId)),
      ...(passkeys.find((p) => p.userId === r.id)?.n ? ["passkey"] : []),
    ],
  }));
}

/** Removes a member from a workspace; refuses to remove the last owner. Ends the user's sessions. */
export async function removeMember(db: Db, workspaceId: string, userId: string, actorId: string) {
  return db.transaction(async (tx) => {
    const [m] = await tx.select().from(t.memberships).where(and(eq(t.memberships.workspaceId, workspaceId), eq(t.memberships.userId, userId)));
    if (!m) return false;
    if (m.role === "owner") {
      const [o] = await tx.select({ n: sql<number>`count(*)::int` }).from(t.memberships).where(and(eq(t.memberships.workspaceId, workspaceId), eq(t.memberships.role, "owner")));
      if ((o?.n ?? 0) <= 1) throw new Error("A workspace needs at least one owner");
    }
    await tx.delete(t.memberships).where(eq(t.memberships.id, m.id));
    await tx.delete(t.authSessions).where(eq(t.authSessions.userId, userId));
    await revokeKeysCreatedBy(tx, userId, workspaceId);
    await tx.insert(t.auditEvents).values({ workspaceId, actorKind: "user", actorId, action: "member.remove", target: userId });
    return true;
  });
}

export async function membershipsOf(db: Db, userId: string) {
  return db
    .select({ workspace: t.workspaces, role: t.memberships.role })
    .from(t.memberships)
    .innerJoin(t.workspaces, eq(t.workspaces.id, t.memberships.workspaceId))
    .where(eq(t.memberships.userId, userId))
    .orderBy(asc(t.workspaces.name));
}

export async function roleIn(db: Db, userId: string, workspaceId: string): Promise<Role | null> {
  const [m] = await db.select().from(t.memberships).where(and(eq(t.memberships.userId, userId), eq(t.memberships.workspaceId, workspaceId)));
  return (m?.role as Role) ?? null;
}

export async function getWorkspace(db: Db, workspaceId: string) {
  const [w] = await db.select().from(t.workspaces).where(eq(t.workspaces.id, workspaceId));
  return w ?? null;
}

export async function listWorkspaces(db: Db) {
  return db.select().from(t.workspaces).orderBy(asc(t.workspaces.createdAt));
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

export async function createApiKey(db: Db, workspaceId: string, name: string, scopes: string[], createdBy?: string) {
  const secret = `ss_${randomToken(24)}`;
  const [row] = await db.insert(t.apiKeys).values({ workspaceId, name, scopes, prefix: secret.slice(0, 10), keyHash: sha256(secret), createdBy }).returning();
  return { key: secret, record: row! };
}

/**
 * The key for a secret, or null when it is unknown or revoked. A key never outlives or outranks its
 * creator: when the creator is no longer a member of the key's workspace or is disabled, the key is
 * refused; its scopes are narrowed to what the creator's current role allows (null when none are left).
 * Keys with no recorded creator (created by the system or the CLI) keep their scopes.
 */
export async function verifyApiKey(db: Db, secret: string) {
  const [k] = await db.select().from(t.apiKeys).where(and(eq(t.apiKeys.keyHash, sha256(secret)), isNull(t.apiKeys.revokedAt)));
  if (!k) return null;
  let scopes = k.scopes;
  if (k.createdBy) {
    const [m] = await db.select({ role: t.memberships.role, disabled: t.users.disabled }).from(t.memberships)
      .innerJoin(t.users, eq(t.users.id, t.memberships.userId))
      .where(and(eq(t.memberships.workspaceId, k.workspaceId), eq(t.memberships.userId, k.createdBy)));
    if (!m || m.disabled) return null;
    scopes = k.scopes.filter((s) => roleHas(m.role as Role, s as Permission));
    if (!scopes.length) return null;
  }
  await db.update(t.apiKeys).set({ lastUsedAt: new Date() }).where(eq(t.apiKeys.id, k.id));
  return { ...k, scopes };
}

/** Revokes the API keys a user created (in one workspace, or everywhere). */
async function revokeKeysCreatedBy(db: Pick<Db, "update">, userId: string, workspaceId?: string) {
  await db.update(t.apiKeys).set({ revokedAt: new Date() })
    .where(and(eq(t.apiKeys.createdBy, userId), isNull(t.apiKeys.revokedAt), workspaceId ? eq(t.apiKeys.workspaceId, workspaceId) : undefined));
}

export async function listApiKeys(db: Db, workspaceId: string) {
  return db.select({ id: t.apiKeys.id, name: t.apiKeys.name, prefix: t.apiKeys.prefix, scopes: t.apiKeys.scopes, lastUsedAt: t.apiKeys.lastUsedAt, revokedAt: t.apiKeys.revokedAt, createdAt: t.apiKeys.createdAt })
    .from(t.apiKeys).where(eq(t.apiKeys.workspaceId, workspaceId)).orderBy(desc(t.apiKeys.createdAt));
}

export async function revokeApiKey(db: Db, workspaceId: string, id: string) {
  await db.update(t.apiKeys).set({ revokedAt: new Date() }).where(and(eq(t.apiKeys.workspaceId, workspaceId), eq(t.apiKeys.id, id)));
}

// ---------------------------------------------------------------------------
// Projects & websites
// ---------------------------------------------------------------------------

export async function createProject(db: Db, workspaceId: string, name: string) {
  const [p] = await db.insert(t.projects).values({ workspaceId, name }).returning();
  return p!;
}

export async function listProjects(db: Db, workspaceId: string) {
  return db.select().from(t.projects).where(eq(t.projects.workspaceId, workspaceId)).orderBy(asc(t.projects.name));
}

export async function createWebsite(db: Db, workspaceId: string, input: { projectId: string; url: string; allowPrivateNetwork?: boolean; renderJs?: boolean; renderMaxPages?: number; crawlMaxPages?: number; crawlMaxDepth?: number; crawlDelayMs?: number; recrawlIntervalHours?: number | null }) {
  const [proj] = await db.select().from(t.projects).where(and(eq(t.projects.id, input.projectId), eq(t.projects.workspaceId, workspaceId)));
  if (!proj) throw new Error("Project not found in this workspace");
  const [w] = await db.insert(t.websites).values({ workspaceId, ...input }).returning();
  return w!;
}

export async function listWebsites(db: Db, workspaceId: string) {
  return db.select().from(t.websites).where(eq(t.websites.workspaceId, workspaceId)).orderBy(asc(t.websites.url));
}

export async function getWebsite(db: Db, workspaceId: string, id: string) {
  const [w] = await db.select().from(t.websites).where(and(eq(t.websites.workspaceId, workspaceId), eq(t.websites.id, id)));
  return w ?? null;
}

export async function findWebsiteByUrl(db: Db, workspaceId: string, url: string) {
  const [w] = await db.select().from(t.websites).where(and(eq(t.websites.workspaceId, workspaceId), eq(t.websites.url, url)));
  return w ?? null;
}

export async function updateWebsite(db: Db, workspaceId: string, id: string, patch: Partial<Pick<typeof t.websites.$inferInsert, "crawlMaxPages" | "crawlMaxDepth" | "crawlDelayMs" | "allowPrivateNetwork" | "recrawlIntervalHours" | "renderJs" | "renderMaxPages">>) {
  await db.update(t.websites).set(patch).where(and(eq(t.websites.workspaceId, workspaceId), eq(t.websites.id, id)));
}

export async function firstOwner(db: Db, workspaceId: string) {
  const [m] = await db.select().from(t.memberships).where(and(eq(t.memberships.workspaceId, workspaceId), eq(t.memberships.role, "owner"))).orderBy(asc(t.memberships.createdAt)).limit(1);
  return m ?? null;
}

export async function ping(db: Db) {
  await db.execute(sql`select 1`);
}

// ---------------------------------------------------------------------------
// Crawls
// ---------------------------------------------------------------------------

export async function createCrawl(db: Db, workspaceId: string, websiteId: string, startUrl: string) {
  const [c] = await db.insert(t.crawls).values({ workspaceId, websiteId, startUrl }).returning();
  return c!;
}

export async function updateCrawl(db: Db, workspaceId: string, id: string, patch: Partial<typeof t.crawls.$inferInsert>) {
  await db.update(t.crawls).set(patch).where(and(eq(t.crawls.workspaceId, workspaceId), eq(t.crawls.id, id)));
}

export async function getCrawl(db: Db, workspaceId: string, id: string) {
  const [c] = await db.select().from(t.crawls).where(and(eq(t.crawls.workspaceId, workspaceId), eq(t.crawls.id, id)));
  return c ?? null;
}

export async function listCrawls(db: Db, workspaceId: string, websiteId?: string, limit = 50) {
  const where = websiteId ? and(eq(t.crawls.workspaceId, workspaceId), eq(t.crawls.websiteId, websiteId)) : eq(t.crawls.workspaceId, workspaceId);
  return db.select().from(t.crawls).where(where).orderBy(desc(t.crawls.createdAt)).limit(limit);
}

export async function previousSucceededCrawl(db: Db, workspaceId: string, websiteId: string, beforeCrawlId: string) {
  const current = await getCrawl(db, workspaceId, beforeCrawlId);
  if (!current) return null;
  const [c] = await db.select().from(t.crawls)
    .where(and(eq(t.crawls.workspaceId, workspaceId), eq(t.crawls.websiteId, websiteId), eq(t.crawls.status, "succeeded"), lt(t.crawls.createdAt, current.createdAt)))
    .orderBy(desc(t.crawls.createdAt)).limit(1);
  return c ?? null;
}

export async function insertPages(db: Db, rows: Array<typeof t.crawlPages.$inferInsert>) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 200) {
    await db.insert(t.crawlPages).values(rows.slice(i, i + 200)).onConflictDoNothing();
  }
}

export async function insertLinks(db: Db, rows: Array<typeof t.crawlLinks.$inferInsert>) {
  for (let i = 0; i < rows.length; i += 500) await db.insert(t.crawlLinks).values(rows.slice(i, i + 500));
}

export type PageSort = "url" | "status" | "words" | "fetchMs" | "depth";

export async function listPages(db: Db, workspaceId: string, crawlId: string, opts: { q?: string; status?: "ok" | "redirect" | "error" | "blocked"; sort?: PageSort; dir?: "asc" | "desc"; limit?: number; offset?: number } = {}) {
  const conds: SQL[] = [eq(t.crawlPages.workspaceId, workspaceId), eq(t.crawlPages.crawlId, crawlId)];
  if (opts.q) conds.push(or(ilike(t.crawlPages.url, `%${opts.q}%`), ilike(t.crawlPages.title, `%${opts.q}%`))!);
  if (opts.status === "ok") conds.push(sql`${t.crawlPages.status} between 200 and 299`);
  if (opts.status === "redirect") conds.push(sql`${t.crawlPages.status} between 300 and 399`);
  if (opts.status === "error") conds.push(sql`(${t.crawlPages.status} >= 400 or ${t.crawlPages.error} is not null)`);
  if (opts.status === "blocked") conds.push(eq(t.crawlPages.blockedByRobots, true));
  const col = { url: t.crawlPages.url, status: t.crawlPages.status, words: t.crawlPages.wordCount, fetchMs: t.crawlPages.fetchMs, depth: t.crawlPages.depth }[opts.sort ?? "url"];
  const where = and(...conds);
  const [rows, [count]] = await Promise.all([
    db.select({ id: t.crawlPages.id, url: t.crawlPages.url, finalUrl: t.crawlPages.finalUrl, status: t.crawlPages.status, finalStatus: t.crawlPages.finalStatus, depth: t.crawlPages.depth, via: t.crawlPages.via, title: t.crawlPages.title, wordCount: t.crawlPages.wordCount, fetchMs: t.crawlPages.fetchMs, bytes: t.crawlPages.bytes, blockedByRobots: t.crawlPages.blockedByRobots, error: t.crawlPages.error, canonical: t.crawlPages.canonical, metaRobots: t.crawlPages.metaRobots })
      .from(t.crawlPages).where(where).orderBy(opts.dir === "desc" ? desc(col) : asc(col), asc(t.crawlPages.url)).limit(Math.min(opts.limit ?? 50, 500)).offset(opts.offset ?? 0),
    db.select({ n: sql<number>`count(*)::int` }).from(t.crawlPages).where(where),
  ]);
  return { rows, total: count?.n ?? 0 };
}

export async function getPage(db: Db, workspaceId: string, crawlId: string, url: string) {
  const [p] = await db.select().from(t.crawlPages).where(and(eq(t.crawlPages.workspaceId, workspaceId), eq(t.crawlPages.crawlId, crawlId), eq(t.crawlPages.url, url)));
  return p ?? null;
}

export async function allPageSnapshots(db: Db, workspaceId: string, crawlId: string) {
  return db.select({ snapshot: t.crawlPages.snapshot }).from(t.crawlPages).where(and(eq(t.crawlPages.workspaceId, workspaceId), eq(t.crawlPages.crawlId, crawlId)));
}

export async function allLinks(db: Db, workspaceId: string, crawlId: string) {
  return db.select().from(t.crawlLinks).where(and(eq(t.crawlLinks.workspaceId, workspaceId), eq(t.crawlLinks.crawlId, crawlId)));
}

export async function linksTo(db: Db, workspaceId: string, crawlId: string, url: string) {
  return db.select().from(t.crawlLinks).where(and(eq(t.crawlLinks.workspaceId, workspaceId), eq(t.crawlLinks.crawlId, crawlId), eq(t.crawlLinks.toUrl, url))).limit(200);
}

// ---------------------------------------------------------------------------
// Findings & duplicate analysis
// ---------------------------------------------------------------------------

export interface FindingInput {
  checkId: string; category: string; severity: "critical" | "high" | "medium" | "low" | "info"; title: string;
  fingerprint: string; affectedUrls: string[]; evidence: Record<string, unknown>; remediation: string;
}

/** Stores findings for a crawl, classifying each as new or persisting and recording resolved ones. */
export async function saveFindings(db: Db, workspaceId: string, websiteId: string, crawlId: string, items: FindingInput[]) {
  const prev = await previousSucceededCrawl(db, workspaceId, websiteId, crawlId);
  const prevFindings = prev
    ? await db.select().from(t.findings).where(and(eq(t.findings.workspaceId, workspaceId), eq(t.findings.crawlId, prev.id), inArray(t.findings.state, ["new", "persisting"])))
    : [];
  const prevFp = new Set(prevFindings.map((f) => f.fingerprint));
  const curFp = new Set(items.map((f) => f.fingerprint));
  const rows: Array<typeof t.findings.$inferInsert> = items.map((f) => ({ workspaceId, websiteId, crawlId, ...f, state: prevFp.has(f.fingerprint) ? "persisting" : "new" }));
  for (const f of prevFindings) {
    if (!curFp.has(f.fingerprint)) rows.push({ workspaceId, websiteId, crawlId, checkId: f.checkId, category: f.category, severity: f.severity, title: f.title, fingerprint: f.fingerprint, affectedUrls: f.affectedUrls, evidence: { ...(f.evidence as object), resolvedSinceCrawl: prev!.id }, remediation: f.remediation, state: "resolved" });
  }
  for (let i = 0; i < rows.length; i += 200) await db.insert(t.findings).values(rows.slice(i, i + 200));
  return { total: rows.length, new: rows.filter((r) => r.state === "new").length, resolved: rows.filter((r) => r.state === "resolved").length };
}

export async function deleteFindingsForCrawl(db: Db, workspaceId: string, crawlId: string) {
  await db.delete(t.findings).where(and(eq(t.findings.workspaceId, workspaceId), eq(t.findings.crawlId, crawlId)));
}

export async function listFindings(db: Db, workspaceId: string, crawlId: string, opts: { severity?: string; category?: string; state?: string; q?: string } = {}) {
  const conds: SQL[] = [eq(t.findings.workspaceId, workspaceId), eq(t.findings.crawlId, crawlId)];
  if (opts.severity) conds.push(eq(t.findings.severity, opts.severity as "high"));
  if (opts.category) conds.push(eq(t.findings.category, opts.category));
  if (opts.state) conds.push(eq(t.findings.state, opts.state as "new"));
  if (opts.q) conds.push(or(ilike(t.findings.title, `%${opts.q}%`), ilike(t.findings.checkId, `%${opts.q}%`))!);
  return db.select().from(t.findings).where(and(...conds))
    .orderBy(sql`array_position(array['critical','high','medium','low','info'], ${t.findings.severity}::text)`, asc(t.findings.checkId));
}

export async function getFinding(db: Db, workspaceId: string, id: string) {
  const [f] = await db.select().from(t.findings).where(and(eq(t.findings.workspaceId, workspaceId), eq(t.findings.id, id)));
  return f ?? null;
}

export async function saveDuplicateAnalysis(db: Db, workspaceId: string, crawlId: string, clusters: Array<Omit<typeof t.duplicateClusters.$inferInsert, "workspaceId" | "crawlId">>, stats: Array<Omit<typeof t.pageStats.$inferInsert, "workspaceId" | "crawlId">>) {
  await db.transaction(async (tx) => {
    await tx.delete(t.duplicateClusters).where(and(eq(t.duplicateClusters.workspaceId, workspaceId), eq(t.duplicateClusters.crawlId, crawlId)));
    await tx.delete(t.pageStats).where(and(eq(t.pageStats.workspaceId, workspaceId), eq(t.pageStats.crawlId, crawlId)));
    if (clusters.length) await tx.insert(t.duplicateClusters).values(clusters.map((c) => ({ ...c, workspaceId, crawlId })));
    for (let i = 0; i < stats.length; i += 200) await tx.insert(t.pageStats).values(stats.slice(i, i + 200).map((s) => ({ ...s, workspaceId, crawlId })));
  });
}

export async function listClusters(db: Db, workspaceId: string, crawlId: string) {
  return db.select().from(t.duplicateClusters).where(and(eq(t.duplicateClusters.workspaceId, workspaceId), eq(t.duplicateClusters.crawlId, crawlId))).orderBy(desc(t.duplicateClusters.maxSimilarity));
}

export async function listPageStats(db: Db, workspaceId: string, crawlId: string, sort: "duplicatePercent" | "pagePower" | "inlinks" = "duplicatePercent") {
  const col = { duplicatePercent: t.pageStats.duplicatePercent, pagePower: t.pageStats.pagePower, inlinks: t.pageStats.inlinks }[sort];
  return db.select().from(t.pageStats).where(and(eq(t.pageStats.workspaceId, workspaceId), eq(t.pageStats.crawlId, crawlId))).orderBy(desc(col), asc(t.pageStats.url));
}

// ---------------------------------------------------------------------------
// Durable job queue (lease-based; expired leases are reclaimed => crash recovery)
// ---------------------------------------------------------------------------

// ---- Execution Fabric: durable job queue --------------------------------------------------
// Claims are serialized by a transaction-scoped advisory lock so concurrency limits hold across
// any number of workers; FOR UPDATE SKIP LOCKED keeps row locking cheap. Every state change a
// worker makes is fenced on (locked_by, status = 'running'): a worker whose lease expired and
// whose job was reclaimed cannot overwrite the new owner's outcome.

/** Advisory lock id that serializes job claims (exported for tests). */
export const CLAIM_LOCK = 7_239_001;

export interface ClaimedJob { id: string; workspaceId: string; type: string; payload: unknown; attempts: number; maxAttempts: number }

export interface EnqueueOptions {
  priority?: number;
  maxAttempts?: number;
  runAt?: Date;
  /** Same key in the same workspace returns the existing job instead of creating another. */
  idempotencyKey?: string;
  /** At most `concurrencyLimit` running jobs share this key across all workers. */
  concurrencyKey?: string;
  concurrencyLimit?: number;
  /** At most `rateLimit` starts per `ratePeriodMs` for jobs sharing this key, across all workers. Retries count. */
  rateKey?: string;
  rateLimit?: number;
  ratePeriodMs?: number;
}

/** Longest rate period; job_claims rows older than this are pruned. */
export const MAX_RATE_PERIOD_MS = 86_400_000;

export async function enqueueJob(db: Db, workspaceId: string, type: string, payload: unknown, opts: EnqueueOptions = {}) {
  if (opts.rateKey !== undefined) {
    if (!Number.isInteger(opts.rateLimit) || opts.rateLimit! < 1) throw new Error("rateLimit must be a positive integer when rateKey is set");
    if (!Number.isInteger(opts.ratePeriodMs) || opts.ratePeriodMs! < 1 || opts.ratePeriodMs! > MAX_RATE_PERIOD_MS) throw new Error(`ratePeriodMs must be between 1 and ${MAX_RATE_PERIOD_MS}`);
  }
  const values = {
    workspaceId, type, payload,
    priority: opts.priority ?? 100,
    maxAttempts: opts.maxAttempts ?? 3,
    runAt: opts.runAt ?? new Date(),
    idempotencyKey: opts.idempotencyKey ?? null,
    concurrencyKey: opts.concurrencyKey ?? null,
    concurrencyLimit: Math.max(1, opts.concurrencyLimit ?? 1),
    rateKey: opts.rateKey ?? null,
    rateLimit: opts.rateKey ? opts.rateLimit! : null,
    ratePeriodMs: opts.rateKey ? opts.ratePeriodMs! : null,
  };
  if (!opts.idempotencyKey) {
    const [j] = await db.insert(t.jobs).values(values).returning();
    return j!;
  }
  const [j] = await db.insert(t.jobs).values(values).onConflictDoNothing().returning();
  if (j) return j;
  const [existing] = await db.select().from(t.jobs).where(and(eq(t.jobs.workspaceId, workspaceId), eq(t.jobs.idempotencyKey, opts.idempotencyKey)));
  return existing!;
}

/**
 * Dead-letters jobs whose lease expired on their final attempt (the worker crashed or hung on the
 * last try) and finalizes cancellation of expired jobs that had a cancel request. Returns them so
 * the caller can settle dependent state (for example the AutoPilot action).
 */
export async function reapExpiredJobs(db: Db) {
  const res = await db.execute(sql`
    UPDATE jobs SET
      status = CASE WHEN cancel_requested THEN 'cancelled' ELSE 'dead' END,
      last_error = CASE WHEN cancel_requested THEN last_error ELSE left(coalesce(last_error || E'\n', '') || 'Lease expired on the final attempt (worker crashed or stalled).', 4000) END,
      locked_by = NULL, locked_until = NULL, finished_at = now()
    WHERE status = 'running' AND locked_until < now() AND (attempts >= max_attempts OR cancel_requested)
    RETURNING id, workspace_id AS "workspaceId", type, payload, status`);
  await db.execute(sql`DELETE FROM job_claims WHERE claimed_at < now() - (${MAX_RATE_PERIOD_MS} || ' milliseconds')::interval`);
  return res.rows as unknown as Array<{ id: string; workspaceId: string; type: string; payload: unknown; status: "dead" | "cancelled" }>;
}

export async function claimJob(db: Db, workerId: string, leaseMs = 60_000, types?: string[]): Promise<ClaimedJob | null> {
  const typeFilter = types?.length ? sql`AND j.type IN (${sql.join(types.map((x) => sql`${x}`), sql`, `)})` : sql``;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`);
    // Rate quotas: the claim lock makes count-then-record atomic, like the concurrency check.
    const res = await tx.execute(sql`
      WITH claimed AS (
      UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_by = ${workerId},
        locked_until = now() + (${leaseMs} || ' milliseconds')::interval,
        started_at = coalesce(started_at, now())
      WHERE id = (
        SELECT j.id FROM jobs j
        WHERE ((j.status = 'queued' AND j.run_at <= now())
            OR (j.status = 'running' AND j.locked_until < now() AND j.attempts < j.max_attempts))
          AND NOT j.cancel_requested
          ${typeFilter}
          AND (j.concurrency_key IS NULL OR (
            SELECT count(*) FROM jobs r
            WHERE r.concurrency_key = j.concurrency_key AND r.id <> j.id
              AND r.status = 'running' AND r.locked_until >= now()) < j.concurrency_limit)
          AND (j.rate_key IS NULL OR (
            SELECT count(*) FROM job_claims c
            WHERE c.rate_key = j.rate_key AND c.claimed_at > now() - (j.rate_period_ms || ' milliseconds')::interval) < j.rate_limit)
        ORDER BY j.priority ASC, j.run_at ASC
        FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, workspace_id AS "workspaceId", type, payload, attempts, max_attempts AS "maxAttempts", rate_key),
      recorded AS (INSERT INTO job_claims (rate_key) SELECT rate_key FROM claimed WHERE rate_key IS NOT NULL)
      SELECT id, "workspaceId", type, payload, attempts, "maxAttempts" FROM claimed`);
    return (res.rows[0] as unknown as ClaimedJob | undefined) ?? null;
  });
}

/** Extends the lease. `held: false` means the lease was lost (reclaimed or finished elsewhere): stop work. */
export async function heartbeatJob(db: Db, id: string, workerId: string, leaseMs = 60_000) {
  const res = await db.execute(sql`
    UPDATE jobs SET locked_until = now() + (${leaseMs} || ' milliseconds')::interval
    WHERE id = ${id} AND locked_by = ${workerId} AND status = 'running'
    RETURNING cancel_requested AS "cancelRequested"`);
  const row = res.rows[0] as { cancelRequested: boolean } | undefined;
  return { held: Boolean(row), cancelRequested: Boolean(row?.cancelRequested) };
}

/** Thrown by withJobLease when the worker no longer holds the job (lease expired, reclaimed or finished elsewhere). */
export class LeaseLostError extends Error {
  constructor(readonly jobId: string, readonly workerId: string) {
    super(`Job ${jobId} is no longer held by ${workerId}`);
    this.name = "LeaseLostError";
  }
}

/**
 * Fenced write: runs `fn` in a transaction that first locks the job row and checks that `workerId`
 * still holds an unexpired lease on the running job; otherwise nothing runs and LeaseLostError is
 * thrown. On success the lease is renewed in the same transaction, so the completion that follows
 * still falls inside it. A worker whose lease lapsed (stalled, paused, partitioned) therefore cannot
 * commit a side effect after another worker has reclaimed the job: claims skip the locked row and
 * the check fails once locked_by has moved on.
 */
export async function withJobLease<T>(db: Db, id: string, workerId: string, leaseMs: number, fn: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const held = await tx.execute(sql`
      SELECT 1 FROM jobs WHERE id = ${id} AND locked_by = ${workerId} AND status = 'running' AND locked_until >= now()
      FOR UPDATE`);
    if (!held.rows.length) throw new LeaseLostError(id, workerId);
    const value = await fn(tx as unknown as Db);
    await tx.execute(sql`UPDATE jobs SET locked_until = greatest(locked_until, now() + (${leaseMs} || ' milliseconds')::interval) WHERE id = ${id}`);
    return value;
  });
}

const fenced = (id: string, workerId: string) => and(eq(t.jobs.id, id), eq(t.jobs.lockedBy, workerId), eq(t.jobs.status, "running"));

/** Returns false when this worker no longer holds the job (its result is discarded). */
export async function completeJob(db: Db, id: string, workerId: string, result: unknown) {
  const r = await db.update(t.jobs).set({ status: "succeeded", result, finishedAt: new Date(), lockedBy: null, lockedUntil: null }).where(fenced(id, workerId)).returning({ id: t.jobs.id });
  return r.length > 0;
}

/** Bounded retry with exponential backoff; after maxAttempts the job is dead-lettered. Returns null when the lease was lost. */
export async function failJob(db: Db, id: string, workerId: string, error: string, minDelayMs = 0): Promise<"retry" | "dead" | null> {
  // A service's own retry-after (minDelayMs, capped at an hour) wins when it is longer than the backoff.
  const floor = Math.min(Math.max(0, Math.round(minDelayMs)), 3_600_000);
  const res = await db.execute(sql`
    UPDATE jobs SET
      status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
      last_error = left(${error}, 4000),
      run_at = now() + (greatest(least(power(2, attempts) * 5000, 900000), ${floor}) || ' milliseconds')::interval,
      locked_by = NULL, locked_until = NULL,
      finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END
    WHERE id = ${id} AND locked_by = ${workerId} AND status = 'running'
    RETURNING status`);
  const row = res.rows[0] as { status: string } | undefined;
  return row ? (row.status === "dead" ? "dead" : "retry") : null;
}

/** Finalizes a cooperative cancellation by the worker that held the job. */
export async function markJobCancelled(db: Db, id: string, workerId: string) {
  const r = await db.update(t.jobs).set({ status: "cancelled", finishedAt: new Date(), lockedBy: null, lockedUntil: null }).where(fenced(id, workerId)).returning({ id: t.jobs.id });
  return r.length > 0;
}

/** Queued jobs are cancelled at once; running jobs get a cancel request their worker honours at its next heartbeat. */
export async function cancelJob(db: Db, workspaceId: string, id: string): Promise<"cancelled" | "requested" | "not-cancellable"> {
  const q = await db.update(t.jobs).set({ status: "cancelled", finishedAt: new Date() })
    .where(and(eq(t.jobs.workspaceId, workspaceId), eq(t.jobs.id, id), eq(t.jobs.status, "queued"))).returning({ id: t.jobs.id });
  if (q.length) return "cancelled";
  const r = await db.update(t.jobs).set({ cancelRequested: true })
    .where(and(eq(t.jobs.workspaceId, workspaceId), eq(t.jobs.id, id), eq(t.jobs.status, "running"))).returning({ id: t.jobs.id });
  return r.length ? "requested" : "not-cancellable";
}

export async function getJob(db: Db, workspaceId: string, id: string) {
  const [j] = await db.select().from(t.jobs).where(and(eq(t.jobs.workspaceId, workspaceId), eq(t.jobs.id, id)));
  return j ?? null;
}

// ---- Execution Fabric: worker registry -----------------------------------------------------

/** A worker is considered lost when it has not reported for this long. */
export const WORKER_STALE_MS = 90_000;

export async function registerWorker(db: Db, w: { id: string; hostname: string; pid: number; jobTypes: string[]; version: string }) {
  await db.insert(t.workers).values({ ...w, status: "running" }).onConflictDoUpdate({
    target: t.workers.id,
    set: { hostname: w.hostname, pid: w.pid, jobTypes: w.jobTypes, version: w.version, status: "running", startedAt: new Date(), lastBeatAt: new Date(), stoppedAt: null, currentJobId: null },
  });
}

export async function workerHeartbeat(db: Db, id: string, currentJobId: string | null) {
  await db.update(t.workers).set({ lastBeatAt: new Date(), currentJobId }).where(eq(t.workers.id, id));
}

export async function recordWorkerOutcome(db: Db, id: string, ok: boolean) {
  await db.update(t.workers).set(ok ? { jobsSucceeded: sql`${t.workers.jobsSucceeded} + 1` } : { jobsFailed: sql`${t.workers.jobsFailed} + 1` }).where(eq(t.workers.id, id));
}

export async function stopWorker(db: Db, id: string) {
  await db.update(t.workers).set({ status: "stopped", stoppedAt: new Date(), currentJobId: null }).where(eq(t.workers.id, id));
}

export async function listWorkers(db: Db, limit = 50) {
  const rows = await db.select({ w: t.workers, ageMs: sql<number>`(extract(epoch from (now() - ${t.workers.lastBeatAt})) * 1000)::float8` })
    .from(t.workers).orderBy(desc(t.workers.lastBeatAt)).limit(limit);
  return rows.map(({ w, ageMs }) => ({ ...w, lastBeatAgoMs: Math.round(Number(ageMs)), state: w.status === "stopped" ? "stopped" as const : Number(ageMs) > WORKER_STALE_MS ? "lost" as const : "running" as const }));
}

export async function listJobs(db: Db, workspaceId?: string, limit = 50) {
  const q = db.select().from(t.jobs);
  return (workspaceId ? q.where(eq(t.jobs.workspaceId, workspaceId)) : q).orderBy(desc(t.jobs.createdAt)).limit(limit);
}

export async function queueStats(db: Db) {
  const rows = await db.select({ status: t.jobs.status, n: sql<number>`count(*)::int` }).from(t.jobs).groupBy(t.jobs.status);
  const expired = await db.select({ n: sql<number>`count(*)::int` }).from(t.jobs).where(and(eq(t.jobs.status, "running"), sql`${t.jobs.lockedUntil} < now()`));
  return { byStatus: Object.fromEntries(rows.map((r) => [r.status, r.n])) as Record<string, number>, expiredLeases: expired[0]?.n ?? 0 };
}

// ---------------------------------------------------------------------------
// Policies & budgets
// ---------------------------------------------------------------------------

export async function policyRulesFor(db: Db, workspaceId: string): Promise<PolicyRule[]> {
  const rows = await db.select().from(t.policyRules).where(eq(t.policyRules.workspaceId, workspaceId));
  return rows.map((r) => ({
    id: r.id,
    effect: r.effect,
    maxRisk: r.maxRisk ?? undefined,
    description: r.description ?? undefined,
    scope: { workspaceId: r.workspaceId, projectId: r.projectId ?? undefined, integration: r.integration ?? undefined, actionType: r.actionType ?? undefined, resource: r.resource ?? undefined },
  }));
}

export async function addPolicyRule(db: Db, workspaceId: string, rule: Omit<typeof t.policyRules.$inferInsert, "workspaceId">) {
  const [r] = await db.insert(t.policyRules).values({ ...rule, workspaceId }).returning();
  return r!;
}

export async function deletePolicyRule(db: Db, workspaceId: string, id: string) {
  await db.delete(t.policyRules).where(and(eq(t.policyRules.workspaceId, workspaceId), eq(t.policyRules.id, id)));
}

export async function setAutonomy(db: Db, workspaceId: string, autonomy: "observe" | "assist" | "autonomous" | "research") {
  await db.update(t.workspaces).set({ autonomy }).where(eq(t.workspaces.id, workspaceId));
}

/** Returns budgets, rolling over any whose period has elapsed. */
export async function budgetsFor(db: Db, workspaceId: string): Promise<Array<BudgetState & { id: string; period: string; periodStart: Date }>> {
  await db.execute(sql`UPDATE resource_budgets SET used = 0, period_start = now()
    WHERE workspace_id = ${workspaceId} AND ((period = 'day' AND period_start < now() - interval '1 day') OR (period = 'month' AND period_start < now() - interval '1 month'))`);
  const rows = await db.select().from(t.resourceBudgets).where(eq(t.resourceBudgets.workspaceId, workspaceId)).orderBy(asc(t.resourceBudgets.kind));
  return rows.map((r) => ({ id: r.id, kind: r.kind, limit: r.limit, used: r.used, period: r.period, periodStart: r.periodStart }));
}

/** Atomically consumes budget; returns false (and consumes nothing) if it would exceed the limit. */
export async function consumeBudget(db: Db, workspaceId: string, kind: BudgetKind, amount: number): Promise<boolean> {
  const res = await db.update(t.resourceBudgets).set({ used: sql`${t.resourceBudgets.used} + ${amount}` })
    .where(and(eq(t.resourceBudgets.workspaceId, workspaceId), eq(t.resourceBudgets.kind, kind), sql`${t.resourceBudgets.used} + ${amount} <= ${t.resourceBudgets.limit}`))
    .returning({ id: t.resourceBudgets.id });
  return res.length > 0;
}

export async function setBudgetLimit(db: Db, workspaceId: string, kind: BudgetKind, limit: number) {
  await db.update(t.resourceBudgets).set({ limit }).where(and(eq(t.resourceBudgets.workspaceId, workspaceId), eq(t.resourceBudgets.kind, kind)));
}

// ---------------------------------------------------------------------------
// Actions (AutoPilot persistence)
// ---------------------------------------------------------------------------

export async function insertAction(db: Db, row: typeof t.actions.$inferInsert) {
  const [a] = await db.insert(t.actions).values(row).returning();
  await db.insert(t.actionEvents).values({ workspaceId: row.workspaceId, actionId: a!.id, toStatus: a!.status, message: "Action recorded" });
  return a!;
}

export async function getAction(db: Db, workspaceId: string, id: string) {
  const [a] = await db.select().from(t.actions).where(and(eq(t.actions.workspaceId, workspaceId), eq(t.actions.id, id)));
  return a ?? null;
}

/** Compare-and-set status update: fails if another process moved the action first. */
export async function updateActionStatus(db: Db, workspaceId: string, id: string, from: string, to: string, message: string, patch: Partial<typeof t.actions.$inferInsert> = {}, data?: unknown) {
  const res = await db.update(t.actions).set({ ...patch, status: to as "queued", updatedAt: new Date() })
    .where(and(eq(t.actions.workspaceId, workspaceId), eq(t.actions.id, id), eq(t.actions.status, from as "queued"))).returning({ id: t.actions.id });
  if (!res.length) return false;
  await db.insert(t.actionEvents).values({ workspaceId, actionId: id, fromStatus: from, toStatus: to, message, data: data ?? null });
  return true;
}

export async function setActionResult(db: Db, workspaceId: string, id: string, result: unknown) {
  await db.update(t.actions).set({ result, updatedAt: new Date() }).where(and(eq(t.actions.workspaceId, workspaceId), eq(t.actions.id, id)));
}

export async function listActions(db: Db, workspaceId: string, opts: { status?: string[]; limit?: number } = {}) {
  const conds: SQL[] = [eq(t.actions.workspaceId, workspaceId)];
  if (opts.status?.length) conds.push(inArray(t.actions.status, opts.status as Array<"queued">));
  return db.select().from(t.actions).where(and(...conds)).orderBy(desc(t.actions.updatedAt)).limit(opts.limit ?? 100);
}

export async function actionEventsFor(db: Db, workspaceId: string, actionId: string) {
  return db.select().from(t.actionEvents).where(and(eq(t.actionEvents.workspaceId, workspaceId), eq(t.actionEvents.actionId, actionId))).orderBy(asc(t.actionEvents.createdAt));
}

/** Growth Memory: prior outcomes of actions with the same memory key. */
export async function actionHistory(db: Db, workspaceId: string, memoryKey: string) {
  return db.select({ id: t.actions.id, status: t.actions.status, result: t.actions.result, updatedAt: t.actions.updatedAt })
    .from(t.actions).where(and(eq(t.actions.workspaceId, workspaceId), eq(t.actions.memoryKey, memoryKey))).orderBy(desc(t.actions.updatedAt)).limit(20);
}

// ---------------------------------------------------------------------------
// Reliability, audit, notifications
// ---------------------------------------------------------------------------

export async function recordHealth(db: Db, component: string, ok: boolean, latencyMs: number | null, detail?: string) {
  await db.insert(t.healthChecks).values({ component, ok, latencyMs, detail });
}

export async function latestHealth(db: Db) {
  const res = await db.execute<{ component: string; ok: boolean; latency_ms: number | null; detail: string | null; checked_at: string }>(sql`
    SELECT DISTINCT ON (component) component, ok, latency_ms, detail, checked_at FROM health_checks ORDER BY component, checked_at DESC`);
  return res.rows;
}

export async function openIncident(db: Db, component: string, severity: "critical" | "high" | "medium" | "low", title: string, evidence: unknown) {
  const [existing] = await db.select().from(t.incidents).where(and(eq(t.incidents.component, component), inArray(t.incidents.status, ["open", "mitigating"])));
  if (existing) return existing;
  const [i] = await db.insert(t.incidents).values({ component, severity, title, evidence }).returning();
  return i!;
}

export async function addRecoveryStep(db: Db, incidentId: string, step: { action: string; ok: boolean; detail?: string }) {
  await db.execute(sql`UPDATE incidents SET status = 'mitigating', recovery_actions = recovery_actions || ${JSON.stringify([{ at: new Date().toISOString(), ...step }])}::jsonb WHERE id = ${incidentId}`);
}

export async function resolveIncidents(db: Db, component: string) {
  await db.update(t.incidents).set({ status: "resolved", resolvedAt: new Date() }).where(and(eq(t.incidents.component, component), inArray(t.incidents.status, ["open", "mitigating"])));
}

export async function listIncidents(db: Db, limit = 50) {
  return db.select().from(t.incidents).orderBy(desc(t.incidents.openedAt)).limit(limit);
}

export async function audit(db: Db, e: typeof t.auditEvents.$inferInsert) {
  await db.insert(t.auditEvents).values(e);
}

export async function listAuditEvents(db: Db, workspaceId: string, limit = 100) {
  return db.select().from(t.auditEvents).where(eq(t.auditEvents.workspaceId, workspaceId)).orderBy(desc(t.auditEvents.createdAt)).limit(limit);
}

export async function notify(db: Db, workspaceId: string, n: { kind: string; severity: "critical" | "high" | "medium" | "low" | "info"; title: string; body?: string; link?: string; dedupeKey?: string }) {
  if (n.dedupeKey) {
    const [dup] = await db.select({ id: t.notifications.id }).from(t.notifications)
      .where(and(eq(t.notifications.workspaceId, workspaceId), eq(t.notifications.dedupeKey, n.dedupeKey), sql`${t.notifications.createdAt} > now() - interval '1 day'`));
    if (dup) return null;
  }
  const [row] = await db.insert(t.notifications).values({ workspaceId, ...n }).returning();
  await emitEvent(db, workspaceId, `notification.${n.kind}`, { id: row!.id, kind: n.kind, severity: n.severity, title: n.title, body: n.body ?? null, link: n.link ?? null, createdAt: row!.createdAt });
  return row!;
}

/** Whether a notification with this dedupe key was ever created (notify() itself only looks back one day). */
export async function notificationExists(db: Db, workspaceId: string, dedupeKey: string) {
  const [r] = await db.select({ id: t.notifications.id }).from(t.notifications).where(and(eq(t.notifications.workspaceId, workspaceId), eq(t.notifications.dedupeKey, dedupeKey))).limit(1);
  return !!r;
}

export async function listNotifications(db: Db, workspaceId: string, limit = 30) {
  return db.select().from(t.notifications).where(eq(t.notifications.workspaceId, workspaceId)).orderBy(desc(t.notifications.createdAt)).limit(limit);
}

export async function markNotificationsRead(db: Db, workspaceId: string) {
  await db.update(t.notifications).set({ readAt: new Date() }).where(and(eq(t.notifications.workspaceId, workspaceId), isNull(t.notifications.readAt)));
}

const publicIntegration = { id: t.integrations.id, provider: t.integrations.provider, label: t.integrations.label, status: t.integrations.status, config: t.integrations.config, capabilities: t.integrations.capabilities, lastError: t.integrations.lastError, consecutiveFailures: t.integrations.consecutiveFailures, lastSuccessAt: t.integrations.lastSuccessAt, createdAt: t.integrations.createdAt };

/** Generic-store connections. Never returns the credential envelope. */
export async function listIntegrations(db: Db, workspaceId: string, provider?: string) {
  return db.select(publicIntegration).from(t.integrations)
    .where(and(eq(t.integrations.workspaceId, workspaceId), provider ? eq(t.integrations.provider, provider) : undefined))
    .orderBy(asc(t.integrations.createdAt));
}

export async function createIntegration(db: Db, workspaceId: string, c: { provider: string; label: string; config: Record<string, unknown>; secret?: string; capabilities?: Record<string, boolean>; createdBy?: string }, secretKey: string) {
  const [row] = await db.insert(t.integrations).values({
    workspaceId, provider: c.provider, label: c.label, config: c.config, status: "connected",
    credentialEnvelope: c.secret ? encryptSecret(c.secret, secretKey) : null,
    capabilities: c.capabilities ?? {}, createdBy: c.createdBy ?? null,
  }).returning(publicIntegration);
  return row!;
}

/** The stored credential, decrypted. For provider code only; never send it to a client. */
export async function integrationSecret(db: Db, workspaceId: string, id: string, secretKey: string) {
  const [row] = await db.select({ env: t.integrations.credentialEnvelope }).from(t.integrations)
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, id)));
  return row?.env ? decryptSecret(row.env, secretKey) : null;
}

export async function setIntegrationStatus(db: Db, workspaceId: string, id: string, status: "connected" | "disabled" | "error", lastError?: string | null) {
  // Turning a connection back on gives it a fresh failure count, like webhooks.
  const r = await db.update(t.integrations).set({ status, ...(lastError !== undefined ? { lastError } : {}), ...(status === "connected" ? { consecutiveFailures: 0 } : {}) })
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, id), sql`${t.integrations.status} <> 'revoked'`)).returning({ id: t.integrations.id });
  return r.length > 0;
}

/** Revokes a connection: the credential is erased, the record is kept for the audit trail. */
export async function revokeIntegration(db: Db, workspaceId: string, id: string) {
  const r = await db.update(t.integrations).set({ status: "revoked", credentialEnvelope: null })
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, id), sql`${t.integrations.status} <> 'revoked'`)).returning({ id: t.integrations.id });
  return r.length > 0;
}

export type HealthState = "healthy" | "degraded" | "failing" | "unknown";

export async function recordIntegrationHealth(db: Db, workspaceId: string, provider: string, connectionId: string, h: { ok: boolean; state: HealthState; detail: string }) {
  const row = { workspaceId, provider, connectionId, ok: h.ok, state: h.state, detail: h.detail.slice(0, 500), checkedAt: new Date() };
  await db.insert(t.integrationHealth).values(row).onConflictDoUpdate({
    target: [t.integrationHealth.provider, t.integrationHealth.connectionId],
    set: { ok: row.ok, state: row.state, detail: row.detail, checkedAt: row.checkedAt },
    setWhere: eq(t.integrationHealth.workspaceId, workspaceId),
  });
}

export async function listIntegrationHealth(db: Db, workspaceId: string, provider?: string) {
  return db.select().from(t.integrationHealth)
    .where(and(eq(t.integrationHealth.workspaceId, workspaceId), provider ? eq(t.integrationHealth.provider, provider) : undefined));
}

export async function deleteIntegrationHealth(db: Db, workspaceId: string, provider: string, connectionId: string) {
  await db.delete(t.integrationHealth).where(and(eq(t.integrationHealth.workspaceId, workspaceId), eq(t.integrationHealth.provider, provider), eq(t.integrationHealth.connectionId, connectionId)));
}

/** Aggregate counts for the workspace dashboard. All values are real row counts. */
export async function workspaceSummary(db: Db, workspaceId: string) {
  const one = async (q: SQL) => Number((await db.execute<{ n: number }>(q)).rows[0]?.n ?? 0);
  const [projectsN, websitesN, crawlsN, openFindings, awaiting, failedActions, runningJobs] = await Promise.all([
    one(sql`select count(*)::int n from projects where workspace_id = ${workspaceId}`),
    one(sql`select count(*)::int n from websites where workspace_id = ${workspaceId}`),
    one(sql`select count(*)::int n from crawls where workspace_id = ${workspaceId}`),
    one(sql`select count(*)::int n from findings f where f.workspace_id = ${workspaceId} and f.state <> 'resolved' and f.crawl_id in (
      select distinct on (website_id) id from crawls where workspace_id = ${workspaceId} and status = 'succeeded' order by website_id, created_at desc)`),
    one(sql`select count(*)::int n from actions where workspace_id = ${workspaceId} and status = 'awaiting_approval'`),
    one(sql`select count(*)::int n from actions where workspace_id = ${workspaceId} and status = 'failed' and updated_at > now() - interval '7 days'`),
    one(sql`select count(*)::int n from jobs where workspace_id = ${workspaceId} and status in ('queued','running')`),
  ]);
  return { projects: projectsN, websites: websitesN, crawls: crawlsN, openFindings, awaitingApproval: awaiting, failedActions7d: failedActions, activeJobs: runningJobs };
}

// ---- Execution Fabric: named leases --------------------------------------------------------

/** Takes or renews the named lease. Returns true when `holder` holds it until now + ttlMs. */
export async function acquireLease(db: Db, name: string, holder: string, ttlMs: number) {
  const res = await db.execute(sql`
    INSERT INTO leases (name, holder, expires_at) VALUES (${name}, ${holder}, now() + (${ttlMs} || ' milliseconds')::interval)
    ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
      WHERE leases.expires_at < now() OR leases.holder = excluded.holder
    RETURNING holder`);
  return res.rows.length > 0;
}

export async function releaseLease(db: Db, name: string, holder: string) {
  await db.delete(t.leases).where(and(eq(t.leases.name, name), eq(t.leases.holder, holder)));
}

export async function findJobByIdempotencyKey(db: Db, workspaceId: string, key: string) {
  const [j] = await db.select().from(t.jobs).where(and(eq(t.jobs.workspaceId, workspaceId), eq(t.jobs.idempotencyKey, key)));
  return j ?? null;
}

// ---- Outbound webhooks ---------------------------------------------------------------------

export const WEBHOOK_JOB = "webhook.deliver";
/** Disable a webhook after this many consecutive failed deliveries (each already retried). */
export const WEBHOOK_DISABLE_AFTER = 20;
/** At most this many delivery attempts per webhook per period, across all workers. */
export const WEBHOOK_RATE = { limit: 60, periodMs: 60_000 } as const;

/** Creates a webhook; returns the signing secret once. `secretKey` is SITESENSE_SECRET_KEY. */
export async function createWebhook(db: Db, workspaceId: string, w: { url: string; description?: string; events: string[]; allowPrivateNetwork?: boolean; createdBy?: string }, secretKey: string) {
  const secret = `whsec_${randomToken(24)}`;
  const [row] = await db.insert(t.webhooks).values({
    workspaceId, url: w.url, description: w.description ?? "", events: w.events, allowPrivateNetwork: w.allowPrivateNetwork ?? false,
    secretEnvelope: encryptSecret(secret, secretKey), createdBy: w.createdBy ?? null,
  }).returning();
  const { secretEnvelope: _omit, ...pub } = row!;
  return { webhook: pub, secret };
}

const publicWebhook = { id: t.webhooks.id, url: t.webhooks.url, description: t.webhooks.description, events: t.webhooks.events, enabled: t.webhooks.enabled, allowPrivateNetwork: t.webhooks.allowPrivateNetwork, consecutiveFailures: t.webhooks.consecutiveFailures, lastDeliveryAt: t.webhooks.lastDeliveryAt, createdAt: t.webhooks.createdAt };

export async function listWebhooks(db: Db, workspaceId: string) {
  return db.select(publicWebhook).from(t.webhooks).where(eq(t.webhooks.workspaceId, workspaceId)).orderBy(asc(t.webhooks.createdAt));
}

export async function deleteWebhook(db: Db, workspaceId: string, id: string) {
  const r = await db.delete(t.webhooks).where(and(eq(t.webhooks.workspaceId, workspaceId), eq(t.webhooks.id, id))).returning({ id: t.webhooks.id });
  return r.length > 0;
}

export async function setWebhookEnabled(db: Db, workspaceId: string, id: string, enabled: boolean) {
  await db.update(t.webhooks).set({ enabled, ...(enabled ? { consecutiveFailures: 0 } : {}) }).where(and(eq(t.webhooks.workspaceId, workspaceId), eq(t.webhooks.id, id)));
}

/** Records an event and queues one delivery per enabled webhook subscribed to it. */
export async function emitEvent(db: Db, workspaceId: string, event: string, data: unknown, onlyWebhookId?: string) {
  const hooks = await db.select({ id: t.webhooks.id, events: t.webhooks.events }).from(t.webhooks)
    .where(and(eq(t.webhooks.workspaceId, workspaceId), eq(t.webhooks.enabled, true), onlyWebhookId ? eq(t.webhooks.id, onlyWebhookId) : undefined));
  const ids: string[] = [];
  for (const h of hooks) {
    if (!onlyWebhookId && !eventMatches(h.events, event)) continue;
    const [d] = await db.insert(t.webhookDeliveries).values({ workspaceId, webhookId: h.id, event, payload: { event, workspaceId, occurredAt: new Date().toISOString(), data } }).returning({ id: t.webhookDeliveries.id });
    await enqueueJob(db, workspaceId, WEBHOOK_JOB, { deliveryId: d!.id }, { maxAttempts: 5, idempotencyKey: `webhook-delivery:${d!.id}`, concurrencyKey: `webhook:${h.id}`, concurrencyLimit: 2, rateKey: `webhook:${h.id}`, rateLimit: WEBHOOK_RATE.limit, ratePeriodMs: WEBHOOK_RATE.periodMs });
    ids.push(d!.id);
  }
  if (!onlyWebhookId) {
    await queueEmailDeliveries(db, workspaceId, event, data);
    await queueChatDeliveries(db, workspaceId, event, data);
  }
  return ids;
}

/** Delivery plus its webhook, including the encrypted secret (worker use only). */
export async function deliveryForSending(db: Db, workspaceId: string, deliveryId: string) {
  const [r] = await db.select({ d: t.webhookDeliveries, w: t.webhooks }).from(t.webhookDeliveries)
    .innerJoin(t.webhooks, eq(t.webhooks.id, t.webhookDeliveries.webhookId))
    .where(and(eq(t.webhookDeliveries.workspaceId, workspaceId), eq(t.webhookDeliveries.id, deliveryId)));
  return r ?? null;
}

export async function recordDeliveryAttempt(db: Db, workspaceId: string, deliveryId: string, webhookId: string, r: { ok: boolean; final: boolean; responseStatus?: number; error?: string; durationMs: number }) {
  await db.update(t.webhookDeliveries).set({
    attempts: sql`${t.webhookDeliveries.attempts} + 1`,
    status: r.ok ? "succeeded" : r.final ? "failed" : "pending",
    responseStatus: r.responseStatus ?? null, error: r.error?.slice(0, 1000) ?? null, durationMs: r.durationMs,
    deliveredAt: r.ok ? new Date() : null,
  }).where(and(eq(t.webhookDeliveries.workspaceId, workspaceId), eq(t.webhookDeliveries.id, deliveryId)));
  if (r.ok) {
    await db.update(t.webhooks).set({ consecutiveFailures: 0, lastDeliveryAt: new Date() }).where(eq(t.webhooks.id, webhookId));
  } else if (r.final) {
    await db.update(t.webhooks).set({
      consecutiveFailures: sql`${t.webhooks.consecutiveFailures} + 1`,
      enabled: sql`${t.webhooks.consecutiveFailures} + 1 < ${WEBHOOK_DISABLE_AFTER}`,
    }).where(eq(t.webhooks.id, webhookId));
  }
}

export async function listDeliveries(db: Db, workspaceId: string, limit = 50) {
  return db.select({ d: t.webhookDeliveries, url: t.webhooks.url }).from(t.webhookDeliveries)
    .innerJoin(t.webhooks, eq(t.webhooks.id, t.webhookDeliveries.webhookId))
    .where(eq(t.webhookDeliveries.workspaceId, workspaceId)).orderBy(desc(t.webhookDeliveries.createdAt)).limit(limit);
}

// ---- Email notifications (SMTP connections in the generic integrations store) ----------------

export const EMAIL_JOB = "email.deliver";
export const SMTP_PROVIDER = "smtp";
/** Turn an SMTP connection off after this many failed deliveries in a row (each already retried). */
export const EMAIL_DISABLE_AFTER = 20;
/** At most this many emails (attempts) per SMTP connection per period, across all workers. */
export const EMAIL_RATE = { limit: 20, periodMs: 60_000 } as const;

/** Queues one email delivery per active SMTP connection subscribed to the event (or only `onlyIntegrationId`, for tests). */
export async function queueEmailDeliveries(db: Db, workspaceId: string, event: string, data: unknown, onlyIntegrationId?: string) {
  const conns = await db.select({ id: t.integrations.id, config: t.integrations.config }).from(t.integrations)
    .where(and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.provider, SMTP_PROVIDER), eq(t.integrations.status, "connected"),
      onlyIntegrationId ? eq(t.integrations.id, onlyIntegrationId) : undefined));
  const ids: string[] = [];
  for (const c of conns) {
    const events = Array.isArray(c.config.events) ? (c.config.events as string[]) : [];
    if (!onlyIntegrationId && !eventMatches(events, event)) continue;
    const [d] = await db.insert(t.emailDeliveries).values({ workspaceId, integrationId: c.id, event, payload: { event, workspaceId, occurredAt: new Date().toISOString(), data } }).returning({ id: t.emailDeliveries.id });
    await enqueueJob(db, workspaceId, EMAIL_JOB, { deliveryId: d!.id }, { maxAttempts: 5, idempotencyKey: `email-delivery:${d!.id}`, concurrencyKey: `smtp:${c.id}`, concurrencyLimit: 1, rateKey: `smtp:${c.id}`, rateLimit: EMAIL_RATE.limit, ratePeriodMs: EMAIL_RATE.periodMs });
    ids.push(d!.id);
  }
  return ids;
}

/** Delivery plus its connection, including the encrypted credential (worker use only). */
export async function emailDeliveryForSending(db: Db, workspaceId: string, deliveryId: string) {
  const [r] = await db.select({ d: t.emailDeliveries, c: t.integrations }).from(t.emailDeliveries)
    .innerJoin(t.integrations, eq(t.integrations.id, t.emailDeliveries.integrationId))
    .where(and(eq(t.emailDeliveries.workspaceId, workspaceId), eq(t.emailDeliveries.id, deliveryId)));
  return r ?? null;
}

export async function recordEmailAttempt(db: Db, workspaceId: string, deliveryId: string, integrationId: string, r: { ok: boolean; final: boolean; replyCode?: number; error?: string; durationMs: number }) {
  await db.update(t.emailDeliveries).set({
    attempts: sql`${t.emailDeliveries.attempts} + 1`,
    status: r.ok ? "succeeded" : r.final ? "failed" : "pending",
    replyCode: r.replyCode ?? null, error: r.error?.slice(0, 1000) ?? null, durationMs: r.durationMs,
    deliveredAt: r.ok ? new Date() : null,
  }).where(and(eq(t.emailDeliveries.workspaceId, workspaceId), eq(t.emailDeliveries.id, deliveryId)));
  const conn = and(eq(t.integrations.workspaceId, workspaceId), eq(t.integrations.id, integrationId));
  if (r.ok) {
    await db.update(t.integrations).set({ consecutiveFailures: 0, lastSuccessAt: new Date(), lastError: null }).where(conn);
  } else if (r.final) {
    const err = r.error?.slice(0, 1000) ?? "Delivery failed";
    await db.update(t.integrations).set({
      consecutiveFailures: sql`${t.integrations.consecutiveFailures} + 1`,
      lastError: err,
      status: sql`CASE WHEN ${t.integrations.status} = 'connected' AND ${t.integrations.consecutiveFailures} + 1 >= ${EMAIL_DISABLE_AFTER} THEN 'disabled' ELSE ${t.integrations.status} END`,
    }).where(conn);
  }
}

export async function listEmailDeliveries(db: Db, workspaceId: string, limit = 50) {
  return db.select({ d: t.emailDeliveries, label: t.integrations.label }).from(t.emailDeliveries)
    .innerJoin(t.integrations, eq(t.integrations.id, t.emailDeliveries.integrationId))
    .where(eq(t.emailDeliveries.workspaceId, workspaceId)).orderBy(desc(t.emailDeliveries.createdAt)).limit(limit);
}

/** The most recent finished delivery of one connection, for health reports. */
export async function lastEmailOutcome(db: Db, workspaceId: string, integrationId: string) {
  const [r] = await db.select().from(t.emailDeliveries)
    .where(and(eq(t.emailDeliveries.workspaceId, workspaceId), eq(t.emailDeliveries.integrationId, integrationId), sql`${t.emailDeliveries.status} <> 'pending'`))
    .orderBy(desc(t.emailDeliveries.createdAt)).limit(1);
  return r ?? null;
}

// ---- Shared rate limits ----------------------------------------------------------------------
// Fixed windows in the database, so every web replica counts against the same limit. One atomic
// upsert per hit: under concurrency PostgreSQL serializes the conflicting rows, so no hit is lost.

export interface RateLimitResult { ok: boolean; count: number; retryAfterSec: number }

/** Counts one hit against `name` and says whether it is within `limit` per `windowMs`. */
export async function rateLimitHit(db: Db, name: string, limit: number, windowMs: number): Promise<RateLimitResult> {
  const res = await db.execute(sql`
    INSERT INTO rate_limits (key, count, reset_at) VALUES (${sha256(name)}, 1, now() + (${windowMs} || ' milliseconds')::interval)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limits.reset_at <= now() THEN 1 ELSE rate_limits.count + 1 END,
      reset_at = CASE WHEN rate_limits.reset_at <= now() THEN excluded.reset_at ELSE rate_limits.reset_at END
    RETURNING count, greatest(0, ceil(extract(epoch FROM (reset_at - now()))))::int AS "retryAfterSec"`);
  const row = res.rows[0] as { count: number; retryAfterSec: number };
  const count = Number(row.count);
  return { ok: count <= limit, count, retryAfterSec: Math.max(1, Number(row.retryAfterSec)) };
}

/** Whether `name` is already over `limit` in its current window, without counting a hit. */
export async function rateLimitExceeded(db: Db, name: string, limit: number): Promise<{ exceeded: boolean; retryAfterSec: number }> {
  const res = await db.execute(sql`
    SELECT count, greatest(1, ceil(extract(epoch FROM (reset_at - now()))))::int AS "retryAfterSec"
    FROM rate_limits WHERE key = ${sha256(name)} AND reset_at > now()`);
  const row = res.rows[0] as { count: number; retryAfterSec: number } | undefined;
  return row && Number(row.count) >= limit ? { exceeded: true, retryAfterSec: Number(row.retryAfterSec) } : { exceeded: false, retryAfterSec: 0 };
}

/** Deletes counters whose window ended more than `graceMs` ago. Returns how many were removed. */
export async function pruneRateLimits(db: Db, graceMs = 60_000) {
  const res = await db.execute(sql`DELETE FROM rate_limits WHERE reset_at < now() - (${graceMs} || ' milliseconds')::interval RETURNING key`);
  return res.rows.length;
}

// ---- Secret key rotation ---------------------------------------------------------------------

export class SecretRotationError extends Error {
  constructor(message: string, readonly failures: Array<{ table: string; id: string }>) {
    super(message);
    this.name = "SecretRotationError";
  }
}

export interface RotationReport { webhookSecrets: number; integrationCredentials: number; dryRun: boolean }

/**
 * Re-encrypts every stored credential (webhook signing secrets, integration credentials such as SMTP
 * passwords) from `oldKey` to `newKey` in one transaction. Every envelope is decrypted with the old
 * key first; if any fails, nothing is written and the error lists the records. With dryRun, only the
 * decryption check runs.
 */
export async function rotateSecrets(db: Db, oldKey: string, newKey: string, opts: { dryRun?: boolean } = {}): Promise<RotationReport> {
  if (!newKey || newKey.length < 32) throw new Error("The new key must be at least 32 characters");
  if (newKey === oldKey) throw new Error("The new key is the same as the current key");
  return db.transaction(async (tx) => {
    // Lock the rows so a concurrent change cannot slip in between reading and rewriting.
    const hooks = (await tx.execute(sql`SELECT id, secret_envelope AS env FROM webhooks ORDER BY id FOR UPDATE`)).rows as Array<{ id: string; env: string }>;
    const creds = (await tx.execute(sql`SELECT id, credential_envelope AS env FROM integrations WHERE credential_envelope IS NOT NULL ORDER BY id FOR UPDATE`)).rows as Array<{ id: string; env: string }>;
    const failures: Array<{ table: string; id: string }> = [];
    const open = (table: string, r: { id: string; env: string }) => {
      try { return decryptSecret(r.env, oldKey); } catch { failures.push({ table, id: r.id }); return null; }
    };
    const plainHooks = hooks.map((r) => ({ id: r.id, plain: open("webhooks", r) }));
    const plainCreds = creds.map((r) => ({ id: r.id, plain: open("integrations", r) }));
    if (failures.length) {
      throw new SecretRotationError(`${failures.length} stored credential(s) cannot be decrypted with the current key, so nothing was changed`, failures);
    }
    if (!opts.dryRun) {
      for (const r of plainHooks) await tx.update(t.webhooks).set({ secretEnvelope: encryptSecret(r.plain!, newKey) }).where(eq(t.webhooks.id, r.id));
      for (const r of plainCreds) await tx.update(t.integrations).set({ credentialEnvelope: encryptSecret(r.plain!, newKey) }).where(eq(t.integrations.id, r.id));
    }
    return { webhookSecrets: hooks.length, integrationCredentials: creds.length, dryRun: Boolean(opts.dryRun) };
  });
}
