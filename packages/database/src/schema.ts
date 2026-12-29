/**
 * SiteSense relational schema (PostgreSQL / PGlite).
 * Every tenant-owned table carries workspace_id; repository functions always filter on it.
 */
import { sql } from "drizzle-orm";
import { bigint, boolean, date, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const ws = () => uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" });

// ---- Tenancy & identity ------------------------------------------------------
export const organizations = pgTable("organizations", { id: id(), name: text("name").notNull(), createdAt: createdAt() });

/**
 * Users. Sign-in is handled by Better Auth (packages/auth), which uses this table as its "user"
 * model: passwords live in auth_accounts (provider "credential"), never here. Emails are stored in
 * lower case (Better Auth looks them up that way; migration 0019 lower-cased existing rows).
 */
export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
  disabled: boolean("disabled").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("users_email_uq").on(sql`lower(${t.email})`)]);

/** Better Auth sessions. The cookie carries the token plus an HMAC signature made with the auth secret. */
export const authSessions = pgTable("auth_sessions", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("auth_sessions_user").on(t.userId)]);

/**
 * Better Auth accounts: one per sign-in method of a user. provider "credential" holds the password
 * hash (SiteSense's scrypt format, so hashes from before Better Auth keep working); "google" and
 * "github" hold the provider's subject and tokens.
 */
export const authAccounts = pgTable("auth_accounts", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("auth_accounts_provider_uq").on(t.providerId, t.accountId), index("auth_accounts_user").on(t.userId)]);

/** Better Auth verification values (password reset tokens, OAuth state, WebAuthn challenges). */
export const authVerifications = pgTable("auth_verifications", {
  id: id(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("auth_verifications_identifier").on(t.identifier)]);

/** TOTP secrets and backup codes (encrypted by Better Auth with the auth secret). */
export const authTwoFactors = pgTable("auth_two_factors", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  verified: boolean("verified").notNull().default(true),
  failedVerificationCount: integer("failed_verification_count").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
}, (t) => [index("auth_two_factors_user").on(t.userId), index("auth_two_factors_secret").on(t.secret)]);

/** WebAuthn credentials (passkeys). */
export const authPasskeys = pgTable("auth_passkeys", {
  id: id(),
  name: text("name"),
  publicKey: text("public_key").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  credentialID: text("credential_id").notNull(),
  counter: integer("counter").notNull(),
  deviceType: text("device_type").notNull(),
  backedUp: boolean("backed_up").notNull(),
  transports: text("transports"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  aaguid: text("aaguid"),
}, (t) => [index("auth_passkeys_user").on(t.userId), uniqueIndex("auth_passkeys_credential_uq").on(t.credentialID)]);

export const workspaces = pgTable("workspaces", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  autonomy: text("autonomy", { enum: ["observe", "assist", "autonomous", "research"] }).notNull().default("assist"),
  createdAt: createdAt(),
});

export const memberships = pgTable("memberships", {
  id: id(),
  workspaceId: ws(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["owner", "admin", "editor", "viewer"] }).notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("memberships_uq").on(t.workspaceId, t.userId)]);

export const apiKeys = pgTable("api_keys", {
  id: id(),
  workspaceId: ws(),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  scopes: jsonb("scopes").$type<string[]>().notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: createdAt(),
});

// ---- Projects & assets ---------------------------------------------------------
export const projects = pgTable("projects", { id: id(), workspaceId: ws(), name: text("name").notNull(), createdAt: createdAt() }, (t) => [index("projects_ws").on(t.workspaceId)]);

export const websites = pgTable("websites", {
  id: id(),
  workspaceId: ws(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  /** Explicit opt-in to crawl private-network hosts (local development only). */
  allowPrivateNetwork: boolean("allow_private_network").notNull().default(false),
  crawlMaxPages: integer("crawl_max_pages").notNull().default(500),
  crawlMaxDepth: integer("crawl_max_depth").notNull().default(10),
  crawlDelayMs: integer("crawl_delay_ms").notNull().default(500),
  recrawlIntervalHours: integer("recrawl_interval_hours"),
  /** Optional JavaScript rendering with headless Chromium (off by default; needs Chromium installed). */
  renderJs: boolean("render_js").notNull().default(false),
  /** Most pages rendered per crawl; the rest are parsed as fetched. */
  renderMaxPages: integer("render_max_pages").notNull().default(50),
  createdAt: createdAt(),
}, (t) => [index("websites_ws").on(t.workspaceId), uniqueIndex("websites_project_url_uq").on(t.projectId, t.url)]);

/**
 * Connections of providers that use the generic store (see @sitesense/integrations). A workspace may
 * hold several connections to one provider (for example two Search Console properties).
 */
export const integrations = pgTable("integrations", {
  id: id(),
  workspaceId: ws(),
  provider: text("provider").notNull(),
  label: text("label").notNull().default(""),
  status: text("status", { enum: ["not_configured", "connected", "disabled", "error", "revoked"] }).notNull().default("not_configured"),
  /** Non-secret settings. Secrets never go here. */
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  /** AES-256-GCM envelope; never plaintext. */
  credentialEnvelope: text("credential_envelope"),
  capabilities: jsonb("capabilities").$type<Record<string, boolean>>().notNull().default({}),
  lastError: text("last_error"),
  /** Delivery providers: failed deliveries in a row (each already retried); reset by a success or by turning the connection on. */
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
}, (t) => [index("integrations_ws_provider").on(t.workspaceId, t.provider)]);

/** Latest health result per connection, for every provider (whatever stores its connections). */
export const integrationHealth = pgTable("integration_health", {
  workspaceId: ws(),
  provider: text("provider").notNull(),
  connectionId: text("connection_id").notNull(),
  ok: boolean("ok").notNull(),
  state: text("state", { enum: ["healthy", "degraded", "failing", "unknown"] }).notNull(),
  detail: text("detail").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.provider, t.connectionId] }), index("integration_health_ws").on(t.workspaceId)]);

// ---- Policies & budgets --------------------------------------------------------
export const policyRules = pgTable("policy_rules", {
  id: id(),
  workspaceId: ws(),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
  integration: text("integration"),
  actionType: text("action_type"),
  resource: text("resource"),
  effect: text("effect", { enum: ["allow", "require_approval", "deny"] }).notNull(),
  maxRisk: text("max_risk", { enum: ["none", "low", "medium", "high", "critical"] }),
  description: text("description"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const resourceBudgets = pgTable("resource_budgets", {
  id: id(),
  workspaceId: ws(),
  kind: text("kind", { enum: ["crawl_pages", "ai_tokens", "ai_cost_cents", "api_calls", "publish_posts", "experiments", "render_pages", "remediations"] }).notNull(),
  period: text("period", { enum: ["day", "month"] }).notNull().default("day"),
  limit: integer("limit").notNull(),
  used: integer("used").notNull().default(0),
  periodStart: timestamp("period_start", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("budgets_ws_kind_uq").on(t.workspaceId, t.kind)]);

// ---- AI provider calls ---------------------------------------------------------
/**
 * One row per request to an AI provider, and per request refused before it was sent (budget, not
 * connected). Prompts are not stored: only their SHA-256, so a call can be matched to its input
 * without keeping crawled content or drafts twice.
 */
export const aiCalls = pgTable("ai_calls", {
  id: id(),
  workspaceId: ws(),
  connectionId: uuid("connection_id").references(() => integrations.id, { onDelete: "set null" }),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  /** What the call was for, such as "contentforge.meta" or "connection.test". */
  purpose: text("purpose").notNull(),
  promptHash: text("prompt_hash").notNull(),
  outcome: text("outcome", { enum: ["ok", "refused", "budget", "not-connected", "rate-limited", "timeout", "error"] }).notNull(),
  stopReason: text("stop_reason"),
  errorType: text("error_type"),
  errorMessage: text("error_message"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
  cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
  /** Cost in millionths of a US dollar, from the connection's prices. */
  costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).notNull().default(0),
  latencyMs: integer("latency_ms").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  requestId: text("request_id"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [index("ai_calls_ws_time").on(t.workspaceId, t.createdAt)]);

// ---- ContentForge -------------------------------------------------------------
/**
 * An AI-generated draft for a person to review. Drafts are never published or applied by SiteSense;
 * "approved" only records that a person with project.write reviewed it.
 */
export const contentDrafts = pgTable("content_drafts", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  crawlId: uuid("crawl_id").references(() => crawls.id, { onDelete: "set null" }),
  kind: text("kind", { enum: ["meta", "brief", "rewrite", "answer"] }).notNull(),
  status: text("status", { enum: ["draft", "approved", "discarded"] }).notNull().default("draft"),
  pageUrl: text("page_url").notNull(),
  body: text("body").notNull(),
  /** The generated text as it came from the model, kept unchanged when a person edits the body. */
  generatedBody: text("generated_body").notNull(),
  /** What the draft was generated from: page URLs, audit finding ids and check ids, crawl and its date. */
  sources: jsonb("sources").$type<{ urls: string[]; findingIds: string[]; checks: string[]; crawlId: string | null; crawledAt: string | null; note?: string; focus?: string }>().notNull(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
  aiCallId: uuid("ai_call_id").references(() => aiCalls.id, { onDelete: "set null" }),
  editedBy: uuid("edited_by").references(() => users.id, { onDelete: "set null" }),
  editedAt: timestamp("edited_at", { withTimezone: true }),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewNote: text("review_note"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [index("content_drafts_ws").on(t.workspaceId, t.createdAt)]);

// ---- Developer and community growth -------------------------------------------
/** One observed reading of a GitHub repository. Stars over time are the series of these readings. */
export const githubRepoSnapshots = pgTable("github_repo_snapshots", {
  id: id(),
  workspaceId: ws(),
  integrationId: uuid("integration_id").references(() => integrations.id, { onDelete: "set null" }),
  repo: text("repo").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
  stars: integer("stars").notNull(),
  forks: integer("forks").notNull(),
  watchers: integer("watchers").notNull(),
  openIssuesAndPrs: integer("open_issues_and_prs").notNull(),
  releases: integer("releases").notNull(),
  releasesCapped: boolean("releases_capped").notNull().default(false),
  latestRelease: jsonb("latest_release").$type<{ tag: string; name: string | null; publishedAt: string | null } | null>(),
  issuesOpened: integer("issues_opened").notNull(),
  issuesClosed: integer("issues_closed").notNull(),
  periodDays: integer("period_days").notNull(),
}, (t) => [index("github_snapshots_repo").on(t.workspaceId, t.repo, t.observedAt)]);

/** One notification posted to Discord or Telegram, with its attempts (like email_deliveries). */
export const chatDeliveries = pgTable("chat_deliveries", {
  id: id(),
  workspaceId: ws(),
  integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  event: text("event").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status", { enum: ["pending", "succeeded", "failed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  httpStatus: integer("http_status"),
  error: text("error"),
  durationMs: integer("duration_ms"),
  createdAt: createdAt(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
}, (t) => [index("chat_deliveries_conn").on(t.integrationId, t.createdAt), index("chat_deliveries_ws").on(t.workspaceId, t.createdAt)]);

// ---- PublishPilot ------------------------------------------------------------------

/**
 * A social post. Status moves draft → in_review → scheduled → publishing → published | failed, with
 * rejected and cancelled on the side. Only the publish job moves it to publishing, and only when an
 * approval with the same content hash exists (social_post_approvals).
 */
export const socialPosts = pgTable("social_posts", {
  id: id(),
  workspaceId: ws(),
  integrationId: uuid("integration_id").references(() => integrations.id, { onDelete: "set null" }),
  provider: text("provider").notNull(),
  text: text("text").notNull(),
  visibility: text("visibility").notNull().default("public"),
  language: text("language"),
  status: text("status", { enum: ["draft", "in_review", "rejected", "scheduled", "publishing", "published", "failed", "cancelled"] }).notNull().default("draft"),
  /** sha256 of provider, connection, text, visibility and language: what an approval approves. */
  contentHash: text("content_hash").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  sourceDraftId: uuid("source_draft_id"),
  submittedAt: timestamp("submitted_at", { withTimezone: true }),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewNote: text("review_note"),
  publishAt: timestamp("publish_at", { withTimezone: true }),
  jobId: uuid("job_id"),
  attempts: integer("attempts").notNull().default(0),
  externalId: text("external_id"),
  externalUrl: text("external_url"),
  error: text("error"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  cancelledBy: uuid("cancelled_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("social_posts_ws").on(t.workspaceId, t.status, t.updatedAt)]);

/** One row per human approval. Never updated or deleted by the app; the publish job requires a matching row. */
export const socialPostApprovals = pgTable("social_post_approvals", {
  id: id(),
  workspaceId: ws(),
  postId: uuid("post_id").notNull().references(() => socialPosts.id, { onDelete: "cascade" }),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  approverName: text("approver_name").notNull(),
  role: text("role").notNull(),
  contentHash: text("content_hash").notNull(),
  publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
}, (t) => [index("social_post_approvals_post").on(t.postId)]);

// ---- Remediation (framework adapters) ------------------------------------------
/**
 * How SiteSense can change one website: an adapter kind and its settings (a local folder for static
 * and Next.js, a WordPress connection id). One per website. `liveVerify` means the website URL serves
 * the changed content directly, so verification re-fetches the live pages.
 */
export const siteConnections = pgTable("site_connections", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  config: jsonb("config").$type<Record<string, unknown>>().notNull(),
  liveVerify: boolean("live_verify").notNull().default(false),
  status: text("status", { enum: ["active", "disabled"] }).notNull().default("active"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("site_connections_website_uq").on(t.websiteId), index("site_connections_ws").on(t.workspaceId)]);

/**
 * A planned change to a website: typed operations, the exact edits (before/after content) and their
 * fingerprint. Only the apply job writes, and only with an approval whose fingerprint matches.
 * Status: awaiting_approval → approved → applying → verifying → applied | rolled_back | failed, with
 * denied, rejected and cancelled on the side; applied → rolling_back → rolled_back for a manual rollback.
 */
export const remediations = pgTable("remediations", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  connectionId: uuid("connection_id").references(() => siteConnections.id, { onDelete: "set null" }),
  adapter: text("adapter").notNull(),
  title: text("title").notNull(),
  status: text("status", { enum: ["awaiting_approval", "denied", "rejected", "approved", "applying", "verifying", "applied", "rolling_back", "rolled_back", "failed", "cancelled"] }).notNull(),
  ops: jsonb("ops").$type<unknown[]>().notNull(),
  edits: jsonb("edits").$type<Array<{ target: string; label: string; before: string | null; after: string | null }>>().notNull(),
  refused: jsonb("refused").$type<Array<{ op: unknown; reason: string }>>().notNull(),
  notes: jsonb("notes").$type<string[]>().notNull(),
  fingerprint: text("fingerprint").notNull(),
  /** Audit finding fingerprints this remediation addresses. */
  findings: jsonb("findings").$type<string[]>().notNull(),
  proposedByKind: text("proposed_by_kind", { enum: ["user", "api_key", "agent"] }).notNull(),
  proposedBy: text("proposed_by").notNull(),
  decision: jsonb("decision").$type<Record<string, unknown>>().notNull(),
  jobId: uuid("job_id"),
  attempts: integer("attempts").notNull().default(0),
  /** Content of every target read just before writing. */
  snapshot: jsonb("snapshot").$type<Array<{ target: string; content: string | null }>>(),
  verification: jsonb("verification").$type<Record<string, unknown>>(),
  preview: jsonb("preview").$type<Record<string, unknown>>(),
  error: text("error"),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewNote: text("review_note"),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("remediations_ws").on(t.workspaceId, t.status, t.updatedAt), index("remediations_website").on(t.websiteId, t.fingerprint)]);

/** One row per approval: a person (owner/admin) or a policy rule. Never updated; the apply job requires a matching row. */
export const remediationApprovals = pgTable("remediation_approvals", {
  id: id(),
  workspaceId: ws(),
  remediationId: uuid("remediation_id").notNull().references(() => remediations.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["person", "policy"] }).notNull(),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  approverName: text("approver_name").notNull(),
  role: text("role"),
  policyRuleId: uuid("policy_rule_id"),
  fingerprint: text("fingerprint").notNull(),
  createdAt: createdAt(),
}, (t) => [index("remediation_approvals_r").on(t.remediationId)]);

/**
 * Digital Twin previews (Phase E3): durable state of one served or source-level preview of a
 * remediation, so a preview survives the worker that built it. A worker holds a preview under a
 * lease (`holder`, `leaseUntil`) and a fencing token (`generation`): every write by a holder is
 * conditional on both, so a worker that lost its lease cannot change the row. When the holder dies,
 * another worker adopts the preview (generation + 1): it re-serves the twin folder when it can reach
 * it on the same host, or re-creates the copy from the project and checks it is byte-identical
 * (`contentHash`). Expired previews are closed and their folders deleted; folders that no active row
 * names are swept. Runtime state: not backed up (the summary lives on remediations.preview).
 * Status: queued → building → ready → expired | closed, or failed / unsupported.
 */
export const previews = pgTable("previews", {
  id: id(),
  workspaceId: ws(),
  remediationId: uuid("remediation_id").notNull().references(() => remediations.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["queued", "building", "ready", "failed", "expired", "closed", "unsupported"] }).notNull().default("queued"),
  /** served: a static copy on 127.0.0.1; source: the adapter's reading of the copy (not served). */
  kind: text("kind", { enum: ["served", "source"] }),
  /** Plan fingerprint the preview was made for. */
  fingerprint: text("fingerprint").notNull(),
  holder: text("holder"),
  /** Hostname of the holder: a twin folder can only be re-served on the host that has it. */
  host: text("host"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  /** Fencing token, incremented on every adoption. */
  generation: integer("generation").notNull().default(0),
  /** How often another worker took the preview over. */
  adoptions: integer("adoptions").notNull().default(0),
  dir: text("dir"),
  url: text("url"),
  port: integer("port"),
  /** Hash of every file of the twin after the plan was applied to it. */
  contentHash: text("content_hash"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  result: jsonb("result").$type<Record<string, unknown>>(),
  error: text("error"),
  requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
}, (t) => [index("previews_remediation").on(t.remediationId, t.createdAt), index("previews_status_lease").on(t.status, t.leaseUntil)]);

// ---- Crawling ------------------------------------------------------------------
export const crawls = pgTable("crawls", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["queued", "running", "succeeded", "failed", "cancelled"] }).notNull().default("queued"),
  startUrl: text("start_url").notNull(),
  stoppedReason: text("stopped_reason"),
  pagesCrawled: integer("pages_crawled").notNull().default(0),
  robotsStatus: integer("robots_status"),
  robotsTxt: jsonb("robots"),
  sitemapUrls: jsonb("sitemap_urls").$type<string[]>().notNull().default([]),
  sitemapErrors: jsonb("sitemap_errors").$type<string[]>().notNull().default([]),
  checkpoint: jsonb("checkpoint"),
  /** JavaScript rendering for this crawl: { requested, available, reason?, rendered, failed }. Null when not requested. */
  rendering: jsonb("rendering"),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("crawls_ws_site").on(t.workspaceId, t.websiteId)]);

export const crawlPages = pgTable("crawl_pages", {
  id: id(),
  workspaceId: ws(),
  crawlId: uuid("crawl_id").notNull().references(() => crawls.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  finalUrl: text("final_url").notNull(),
  status: integer("status"),
  finalStatus: integer("final_status"),
  depth: integer("depth").notNull(),
  via: text("via").notNull(),
  title: text("title"),
  metaDescription: text("meta_description"),
  canonical: text("canonical"),
  metaRobots: text("meta_robots"),
  wordCount: integer("word_count"),
  bytes: integer("bytes").notNull().default(0),
  fetchMs: integer("fetch_ms").notNull().default(0),
  contentType: text("content_type"),
  blockedByRobots: boolean("blocked_by_robots").notNull().default(false),
  error: text("error"),
  contentHash: text("content_hash"),
  /** Full crawl record (redirect chain, headers, extract) for evidence and re-analysis. */
  snapshot: jsonb("snapshot").notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("crawl_pages_uq").on(t.crawlId, t.url), index("crawl_pages_ws").on(t.workspaceId)]);

export const crawlLinks = pgTable("crawl_links", {
  id: id(),
  workspaceId: ws(),
  crawlId: uuid("crawl_id").notNull().references(() => crawls.id, { onDelete: "cascade" }),
  fromUrl: text("from_url").notNull(),
  toUrl: text("to_url").notNull(),
  internal: boolean("internal").notNull(),
  nofollow: boolean("nofollow").notNull(),
  anchorText: text("anchor_text"),
  targetStatus: integer("target_status"),
}, (t) => [index("crawl_links_crawl").on(t.crawlId, t.internal)]);

// ---- CompetitorGraph -------------------------------------------------------------
/** A competitor site a workspace compares one of its websites with. Crawled politely, never changed. */
export const competitors = pgTable("competitors", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  label: text("label").notNull().default(""),
  allowPrivateNetwork: boolean("allow_private_network").notNull().default(false),
  crawlMaxPages: integer("crawl_max_pages").notNull().default(100),
  crawlMaxDepth: integer("crawl_max_depth").notNull().default(5),
  crawlDelayMs: integer("crawl_delay_ms").notNull().default(1000),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
}, (t) => [index("competitors_ws").on(t.workspaceId), uniqueIndex("competitors_site_url_uq").on(t.websiteId, t.url)]);

/** One crawl of a competitor. */
export const competitorCrawls = pgTable("competitor_crawls", {
  id: id(),
  workspaceId: ws(),
  competitorId: uuid("competitor_id").notNull().references(() => competitors.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["running", "succeeded", "failed", "cancelled"] }).notNull().default("running"),
  startUrl: text("start_url").notNull(),
  pagesCrawled: integer("pages_crawled").notNull().default(0),
  stoppedReason: text("stopped_reason"),
  robotsStatus: integer("robots_status"),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [index("competitor_crawls_comp").on(t.workspaceId, t.competitorId, t.startedAt)]);

/** Page inventory of a competitor crawl: what was observed, plus the page's topic terms. */
export const competitorPages = pgTable("competitor_pages", {
  id: id(),
  workspaceId: ws(),
  crawlId: uuid("crawl_id").notNull().references(() => competitorCrawls.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  finalUrl: text("final_url").notNull(),
  status: integer("status"),
  title: text("title"),
  h1: text("h1"),
  wordCount: integer("word_count"),
  blockedByRobots: boolean("blocked_by_robots").notNull().default(false),
  error: text("error"),
  terms: jsonb("terms").$type<string[]>().notNull().default([]),
}, (t) => [uniqueIndex("competitor_pages_uq").on(t.crawlId, t.url), index("competitor_pages_ws").on(t.workspaceId)]);

/**
 * Links to one of the workspace's websites, observed on a page SiteSense crawled: a competitor page
 * (source_kind "competitor") or a page of another of the workspace's websites ("website").
 * Provenance: source, crawl and first/last time seen. lost_at is set when a later crawl fetched the
 * source page and the link was gone.
 */
export const backlinks = pgTable("backlinks", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  sourceKind: text("source_kind", { enum: ["competitor", "website"] }).notNull(),
  /** competitors.id or websites.id, by source_kind. */
  sourceId: uuid("source_id").notNull(),
  sourceUrl: text("source_url").notNull(),
  targetUrl: text("target_url").notNull(),
  anchorText: text("anchor_text"),
  nofollow: boolean("nofollow").notNull().default(false),
  /** The crawl (competitor_crawls.id or crawls.id) that last observed the link. */
  lastCrawlId: uuid("last_crawl_id").notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  lostAt: timestamp("lost_at", { withTimezone: true }),
}, (t) => [uniqueIndex("backlinks_uq").on(t.websiteId, t.sourceKind, t.sourceUrl, t.targetUrl), index("backlinks_ws_site").on(t.workspaceId, t.websiteId), index("backlinks_source").on(t.sourceKind, t.sourceId)]);
// ---- OAuth and Search Console ---------------------------------------------------
/**
 * A pending OAuth authorization (one browser round trip to the provider). Single use, short-lived.
 * Only a hash of `state` is stored; the PKCE verifier is encrypted.
 */
export const oauthStates = pgTable("oauth_states", {
  id: id(),
  workspaceId: ws(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  stateHash: text("state_hash").notNull().unique(),
  verifierEnvelope: text("verifier_envelope").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  /** Non-secret context to carry through the round trip, such as the website to link. */
  context: jsonb("context").$type<Record<string, unknown>>().notNull().default({}),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

/** One Search Console sync run of one connection (an `integrations` row, provider "google-search-console"). */
export const gscSyncs = pgTable("gsc_syncs", {
  id: id(),
  workspaceId: ws(),
  integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  siteUrl: text("site_url").notNull(),
  startDate: date("start_date").notNull(),
  endDate: date("end_date").notNull(),
  status: text("status", { enum: ["running", "succeeded", "failed"] }).notNull().default("running"),
  rows: integer("rows").notNull().default(0),
  requests: integer("requests").notNull().default(0),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [index("gsc_syncs_integration").on(t.integrationId, t.startedAt)]);

/**
 * Search Analytics rows as Google Search Console reported them (provenance: observed, Google Search
 * Console; web search; final data). One row per property, date, query and page.
 */
export const gscRows = pgTable("gsc_rows", {
  workspaceId: ws(),
  integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  websiteId: uuid("website_id").references(() => websites.id, { onDelete: "set null" }),
  siteUrl: text("site_url").notNull(),
  date: date("date").notNull(),
  query: text("query").notNull(),
  page: text("page").notNull(),
  clicks: integer("clicks").notNull(),
  impressions: integer("impressions").notNull(),
  ctr: real("ctr").notNull(),
  position: real("position").notNull(),
  syncId: uuid("sync_id").notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.integrationId, t.siteUrl, t.date, t.query, t.page] }),
  index("gsc_rows_ws_website_date").on(t.workspaceId, t.websiteId, t.date),
]);

// ---- ConversionPilot (first-party event collection) -------------------------------
/**
 * Tracking settings of one website. `site_key` is public (it is in the page's script tag); it only
 * identifies the website, it grants no access. No IP address is ever stored (see docs/conversions.md).
 */
export const conversionSites = pgTable("conversion_sites", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  siteKey: text("site_key").notNull().unique(),
  enabled: boolean("enabled").notNull().default(true),
  /** "none": no identifier on the visitor's device (default). "session": a random id in sessionStorage. "local": a random id in localStorage, renewed every 30 days. */
  identity: text("identity", { enum: ["none", "session", "local"] }).notNull().default("none"),
  /** Origins (scheme://host[:port]) allowed to send events. */
  allowedOrigins: jsonb("allowed_origins").$type<string[]>().notNull(),
  /** Events and exposures older than this are deleted. */
  retentionDays: integer("retention_days").notNull().default(180),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("conversion_sites_website_uq").on(t.websiteId), index("conversion_sites_ws").on(t.workspaceId)]);

/** One pageview or custom event, as the tracking script sent it. Path only (no query string), referrer host only, no IP. */
export const conversionEvents = pgTable("conversion_events", {
  id: id(),
  workspaceId: ws(),
  siteId: uuid("site_id").notNull().references(() => conversionSites.id, { onDelete: "cascade" }),
  type: text("type", { enum: ["pageview", "event"] }).notNull(),
  name: text("name"),
  path: text("path").notNull(),
  referrerHost: text("referrer_host"),
  /** Random id from the visitor's browser when the site's identity mode allows one; otherwise null. */
  visitorId: text("visitor_id"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("conversion_events_site_time").on(t.siteId, t.receivedAt), index("conversion_events_visitor").on(t.siteId, t.visitorId)]);

/** A conversion goal: a page path (exact, or a prefix ending in *) or a custom event name. */
export const conversionGoals = pgTable("conversion_goals", {
  id: id(),
  workspaceId: ws(),
  siteId: uuid("site_id").notNull().references(() => conversionSites.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["path", "event"] }).notNull(),
  match: text("match").notNull(),
  createdAt: createdAt(),
}, (t) => [index("conversion_goals_site").on(t.workspaceId, t.siteId)]);

/** An ordered funnel of 2 to 6 steps, each a path or event match like a goal. */
export const conversionFunnels = pgTable("conversion_funnels", {
  id: id(),
  workspaceId: ws(),
  siteId: uuid("site_id").notNull().references(() => conversionSites.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  steps: jsonb("steps").$type<Array<{ kind: "path" | "event"; match: string }>>().notNull(),
  createdAt: createdAt(),
}, (t) => [index("conversion_funnels_site").on(t.workspaceId, t.siteId)]);

/** A simple A/B experiment with two variants, measured against one goal. */
export const experiments = pgTable("experiments", {
  id: id(),
  workspaceId: ws(),
  siteId: uuid("site_id").notNull().references(() => conversionSites.id, { onDelete: "cascade" }),
  /** The name the website passes to sitesense.variant(key, variants). */
  key: text("key").notNull(),
  name: text("name").notNull(),
  variants: jsonb("variants").$type<string[]>().notNull(),
  goalId: uuid("goal_id").notNull().references(() => conversionGoals.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["draft", "running", "stopped"] }).notNull().default("draft"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("experiments_site_key_uq").on(t.siteId, t.key), index("experiments_ws").on(t.workspaceId)]);

/** The first time a visitor saw an experiment, with the variant SiteSense computed for them. */
export const experimentExposures = pgTable("experiment_exposures", {
  workspaceId: ws(),
  experimentId: uuid("experiment_id").notNull().references(() => experiments.id, { onDelete: "cascade" }),
  visitorId: text("visitor_id").notNull(),
  variant: text("variant").notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.experimentId, t.visitorId] }), index("experiment_exposures_time").on(t.experimentId, t.firstSeenAt)]);

// ---- Findings & analysis -----------------------------------------------------
export const findings = pgTable("findings", {
  id: id(),
  workspaceId: ws(),
  websiteId: uuid("website_id").notNull().references(() => websites.id, { onDelete: "cascade" }),
  crawlId: uuid("crawl_id").notNull().references(() => crawls.id, { onDelete: "cascade" }),
  checkId: text("check_id").notNull(),
  category: text("category").notNull(),
  severity: text("severity", { enum: ["critical", "high", "medium", "low", "info"] }).notNull(),
  title: text("title").notNull(),
  fingerprint: text("fingerprint").notNull(),
  affectedUrls: jsonb("affected_urls").$type<string[]>().notNull(),
  evidence: jsonb("evidence").notNull(),
  remediation: text("remediation").notNull(),
  /** new | persisting | resolved — computed against the website's previous crawl. */
  state: text("state", { enum: ["new", "persisting", "resolved"] }).notNull().default("new"),
  createdAt: createdAt(),
}, (t) => [index("findings_ws_crawl").on(t.workspaceId, t.crawlId), index("findings_fp").on(t.websiteId, t.fingerprint)]);

export const duplicateClusters = pgTable("duplicate_clusters", {
  id: id(),
  workspaceId: ws(),
  crawlId: uuid("crawl_id").notNull().references(() => crawls.id, { onDelete: "cascade" }),
  clusterKey: text("cluster_key").notNull(),
  kind: text("kind", { enum: ["exact", "near"] }).notNull(),
  urls: jsonb("urls").$type<string[]>().notNull(),
  maxSimilarity: real("max_similarity").notNull(),
  canonicalCandidate: text("canonical_candidate").notNull(),
  canonicalReason: text("canonical_reason").notNull(),
});

export const pageStats = pgTable("page_stats", {
  id: id(),
  workspaceId: ws(),
  crawlId: uuid("crawl_id").notNull().references(() => crawls.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  contentWords: integer("content_words").notNull(),
  matchedWords: integer("matched_words").notNull(),
  duplicatePercent: real("duplicate_percent").notNull(),
  pagePower: real("page_power").notNull(),
  inlinks: integer("inlinks").notNull(),
  outlinksInternal: integer("outlinks_internal").notNull(),
  outlinksExternal: integer("outlinks_external").notNull(),
  skipped: text("skipped"),
}, (t) => [index("page_stats_crawl").on(t.crawlId)]);

// ---- AutoPilot -------------------------------------------------------------------
export const ACTION_STATUSES = ["discovered", "proposed", "awaiting_approval", "approved", "queued", "running", "verifying", "succeeded", "failed", "rolled_back", "cancelled", "unsupported"] as const;

export const actions = pgTable("actions", {
  id: id(),
  workspaceId: ws(),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
  agent: text("agent").notNull(),
  actionType: text("action_type").notNull(),
  trigger: text("trigger").notNull(),
  title: text("title").notNull(),
  status: text("status", { enum: ACTION_STATUSES }).notNull(),
  risk: text("risk", { enum: ["none", "low", "medium", "high", "critical"] }).notNull(),
  mutates: boolean("mutates").notNull(),
  targets: jsonb("targets").$type<string[]>().notNull(),
  input: jsonb("input").notNull(),
  inputEvidence: jsonb("input_evidence").$type<string[]>().notNull().default([]),
  expectedResult: text("expected_result").notNull(),
  verification: jsonb("verification").notNull(),
  authorization: jsonb("authorization"),
  budget: jsonb("budget"),
  retryPolicy: jsonb("retry_policy").notNull(),
  attempts: integer("attempts").notNull().default(0),
  rollback: jsonb("rollback"),
  result: jsonb("result"),
  score: jsonb("score"),
  /** Similarity key used by Growth Memory to recognise repeated attempts. */
  memoryKey: text("memory_key").notNull(),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("actions_ws_status").on(t.workspaceId, t.status), index("actions_memory").on(t.workspaceId, t.memoryKey)]);

export const actionEvents = pgTable("action_events", {
  id: id(),
  workspaceId: ws(),
  actionId: uuid("action_id").notNull().references(() => actions.id, { onDelete: "cascade" }),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  message: text("message").notNull(),
  data: jsonb("data"),
  createdAt: createdAt(),
}, (t) => [index("action_events_action").on(t.actionId)]);

// ---- Durable job queue -------------------------------------------------------------
export const jobs = pgTable("jobs", {
  id: id(),
  workspaceId: ws(),
  type: text("type").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status", { enum: ["queued", "running", "succeeded", "failed", "dead", "cancelled"] }).notNull().default("queued"),
  priority: integer("priority").notNull().default(100),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
  lockedBy: text("locked_by"),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lastError: text("last_error"),
  result: jsonb("result"),
  /** Same key in the same workspace enqueues at most one job (duplicate-execution prevention). */
  idempotencyKey: text("idempotency_key"),
  /** Jobs sharing a key run at most concurrencyLimit at a time across all workers (e.g. per provider or per host). */
  concurrencyKey: text("concurrency_key"),
  concurrencyLimit: integer("concurrency_limit").notNull().default(1),
  /** Jobs sharing a rate key start at most rateLimit times per ratePeriodMs across all workers (retries count). */
  rateKey: text("rate_key"),
  rateLimit: integer("rate_limit"),
  ratePeriodMs: integer("rate_period_ms"),
  /** Set for a running job; the worker sees it on its next heartbeat and aborts. */
  cancelRequested: boolean("cancel_requested").notNull().default(false),
  createdAt: createdAt(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [
  index("jobs_claim").on(t.status, t.runAt, t.priority),
  uniqueIndex("jobs_idempotency_uq").on(t.workspaceId, t.idempotencyKey).where(sql`${t.idempotencyKey} IS NOT NULL`),
  index("jobs_concurrency").on(t.concurrencyKey, t.status),
]);

// ---- Outbound webhooks ----------------------------------------------------------
export const webhooks = pgTable("webhooks", {
  id: id(),
  workspaceId: ws(),
  url: text("url").notNull(),
  description: text("description").notNull().default(""),
  /** HMAC signing secret, AES-256-GCM encrypted with SITESENSE_SECRET_KEY. */
  secretEnvelope: text("secret_envelope").notNull(),
  /** Event names or prefixes ending in "*", e.g. ["notification.*"]. */
  events: jsonb("events").$type<string[]>().notNull(),
  enabled: boolean("enabled").notNull().default(true),
  allowPrivateNetwork: boolean("allow_private_network").notNull().default(false),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
}, (t) => [index("webhooks_ws").on(t.workspaceId)]);

export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: id(),
  workspaceId: ws(),
  webhookId: uuid("webhook_id").notNull().references(() => webhooks.id, { onDelete: "cascade" }),
  event: text("event").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status", { enum: ["pending", "succeeded", "failed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  responseStatus: integer("response_status"),
  error: text("error"),
  durationMs: integer("duration_ms"),
  createdAt: createdAt(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
}, (t) => [index("webhook_deliveries_hook").on(t.webhookId, t.createdAt)]);

/** One email notification to one SMTP connection (an `integrations` row with provider "smtp"). */
export const emailDeliveries = pgTable("email_deliveries", {
  id: id(),
  workspaceId: ws(),
  integrationId: uuid("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  event: text("event").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status", { enum: ["pending", "succeeded", "failed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  /** Last SMTP reply code, when the server answered. */
  replyCode: integer("reply_code"),
  error: text("error"),
  durationMs: integer("duration_ms"),
  createdAt: createdAt(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
}, (t) => [index("email_deliveries_conn").on(t.integrationId, t.createdAt), index("email_deliveries_ws").on(t.workspaceId, t.createdAt)]);

/** Fixed-window rate-limit counters shared by every web replica. `key` is a SHA-256 of the limit name, so no email or IP is stored. */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
}, (t) => [index("rate_limits_reset").on(t.resetAt)]);

/** One row per claim of a job with a rate key, for rate quotas. Runtime state, pruned after a day. */
export const jobClaims = pgTable("job_claims", {
  id: id(),
  rateKey: text("rate_key").notNull(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("job_claims_key_time").on(t.rateKey, t.claimedAt)]);

/** Named leases: exactly one holder at a time (for example the AutoPilot scheduler across many workers). */
export const leases = pgTable("leases", {
  name: text("name").primaryKey(),
  holder: text("holder").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** Registered worker processes (Execution Fabric). Not tenant-owned: workers serve all workspaces. */
export const workers = pgTable("workers", {
  id: text("id").primaryKey(),
  hostname: text("hostname").notNull(),
  pid: integer("pid").notNull(),
  jobTypes: jsonb("job_types").$type<string[]>().notNull(),
  version: text("version").notNull(),
  status: text("status", { enum: ["running", "stopped"] }).notNull().default("running"),
  currentJobId: uuid("current_job_id"),
  jobsSucceeded: integer("jobs_succeeded").notNull().default(0),
  jobsFailed: integer("jobs_failed").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  lastBeatAt: timestamp("last_beat_at", { withTimezone: true }).notNull().defaultNow(),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
});

/**
 * How each SiteSense process loaded each plugin (trusted, isolated, refused) and, for isolated plugins,
 * their health. Written by the process itself; runtime state, not backed up.
 */
export const pluginStatus = pgTable("plugin_status", {
  /** `<process id>|<plugin name>` */
  id: text("id").primaryKey(),
  processId: text("process_id").notNull(),
  processKind: text("process_kind", { enum: ["web", "worker", "cli"] }).notNull(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  mode: text("mode", { enum: ["trusted", "isolated", "refused"] }).notNull(),
  decision: text("decision").notNull(),
  /** integrity, capabilities, checks, path, error */
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull(),
  health: jsonb("health").$type<Record<string, unknown> | null>(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("plugin_status_name_idx").on(t.name)]);

/** An administrator's request to re-enable a plugin that was disabled for repeated failures, in every process. */
export const pluginEnableRequests = pgTable("plugin_enable_requests", {
  name: text("name").primaryKey(),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  requestedBy: text("requested_by").notNull(),
});

// ---- Reliability ---------------------------------------------------------------
export const healthChecks = pgTable("health_checks", {
  id: id(),
  component: text("component").notNull(),
  ok: boolean("ok").notNull(),
  latencyMs: integer("latency_ms"),
  detail: text("detail"),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("health_component").on(t.component, t.checkedAt)]);

export const incidents = pgTable("incidents", {
  id: id(),
  component: text("component").notNull(),
  severity: text("severity", { enum: ["critical", "high", "medium", "low"] }).notNull(),
  status: text("status", { enum: ["open", "mitigating", "resolved"] }).notNull().default("open"),
  title: text("title").notNull(),
  evidence: jsonb("evidence").notNull(),
  recoveryActions: jsonb("recovery_actions").$type<Array<{ at: string; action: string; ok: boolean; detail?: string }>>().notNull().default([]),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
});

// ---- Audit trail & notifications -------------------------------------------------
export const auditEvents = pgTable("audit_events", {
  id: id(),
  workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  actorKind: text("actor_kind", { enum: ["user", "agent", "api_key", "system"] }).notNull(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  target: text("target"),
  data: jsonb("data"),
  createdAt: createdAt(),
}, (t) => [index("audit_ws_time").on(t.workspaceId, t.createdAt)]);

export const notifications = pgTable("notifications", {
  id: id(),
  workspaceId: ws(),
  kind: text("kind").notNull(),
  severity: text("severity", { enum: ["critical", "high", "medium", "low", "info"] }).notNull(),
  title: text("title").notNull(),
  body: text("body"),
  link: text("link"),
  dedupeKey: text("dedupe_key"),
  readAt: timestamp("read_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("notifications_ws").on(t.workspaceId, t.createdAt)]);
