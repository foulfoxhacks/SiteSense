/**
 * The integration provider contract. Every connectable provider implements IntegrationProvider.
 * Providers that are only planned are PlannedProvider records: they are listed so the product is
 * honest about its roadmap, and the lifecycle functions refuse to connect them.
 *
 * Storage is the provider's choice. Providers with one simple credential use the generic
 * `integrations` table (repo.createIntegration and friends). Providers with their own model, such as
 * webhooks, keep their own tables. Health results go to `integration_health` for all of them.
 */
import type { Db, HealthState } from "@sitesense/database";

export type ProviderCategory = "notifications" | "search-data" | "analytics" | "developer" | "social" | "community" | "ai" | "websites";

export const CATEGORY_LABELS: Record<ProviderCategory, string> = {
  notifications: "Notifications",
  "search-data": "Search data",
  analytics: "Analytics",
  developer: "Developer",
  social: "Social",
  community: "Community",
  ai: "AI providers",
  websites: "Websites",
};

export interface ConfigField {
  key: string;
  label: string;
  type: "url" | "text" | "secret" | "boolean" | "multiselect" | "number" | "select" | "email" | "emails";
  required?: boolean;
  help?: string;
  options?: ReadonlyArray<{ value: string; label: string }>;
}

export interface ProviderContext {
  db: Db;
  workspaceId: string;
  /** The user acting, for audit records. */
  actorId?: string;
  /** SITESENSE_SECRET_KEY, for encrypting stored credentials. */
  secretKey: string;
  /** Extra trusted CA certificates (PEM) for providers that open TLS connections themselves. Tests use it; deployments use NODE_EXTRA_CA_CERTS. */
  tlsCa?: string;
}

export type ConnectionState = "active" | "disabled" | "error" | "revoked";

export interface ConnectionSummary {
  id: string;
  providerId: string;
  label: string;
  state: ConnectionState;
  /** Short non-secret facts to show, such as subscribed events. */
  facts: string[];
  createdAt: Date;
}

export interface HealthResult {
  ok: boolean;
  state: HealthState;
  detail: string;
}

export type ValidationResult<C> = { ok: true; config: C } | { ok: false; errors: Record<string, string> };

export interface IntegrationProvider<C = Record<string, unknown>> {
  kind: "available";
  id: string;
  name: string;
  category: ProviderCategory;
  description: string;
  auth: "none" | "signing-secret" | "api-key" | "oauth2" | "password";
  /** What a connection lets SiteSense do, e.g. "notifications.deliver". */
  capabilities: readonly string[];
  /** Where users manage connections, when the provider has its own page. */
  managePath?: string;
  configFields: readonly ConfigField[];
  /** Parse and check user input. May do network checks (for example SSRF checks). */
  validate(ctx: ProviderContext, input: Record<string, unknown>): Promise<ValidationResult<C>>;
  /** Store a validated connection. Returns a secret only when it must be shown to the user once. */
  connect(ctx: ProviderContext, config: C): Promise<{ connection: ConnectionSummary; secret?: string }>;
  list(ctx: ProviderContext): Promise<ConnectionSummary[]>;
  /** Report health from real evidence. Never invent a healthy state. Returns null for an unknown id. */
  health(ctx: ProviderContext, connectionId: string): Promise<HealthResult | null>;
  /** Returns false when the id is unknown in this workspace. */
  setEnabled(ctx: ProviderContext, connectionId: string, enabled: boolean): Promise<boolean>;
  /** Remove access: erase credentials and stop all use. Returns false when the id is unknown. */
  revoke(ctx: ProviderContext, connectionId: string): Promise<boolean>;
}

export interface PlannedProvider {
  kind: "planned";
  id: string;
  name: string;
  category: ProviderCategory;
  /** What building and verifying the adapter needs, in plain words. */
  requirement: string;
}

export type ProviderEntry = IntegrationProvider<any> | PlannedProvider;
