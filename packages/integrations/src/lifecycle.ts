/**
 * The only way the app changes integrations. Each call resolves the provider, enforces that it is
 * connectable, records health, and writes an audit event. Permission checks stay with the caller.
 */
import * as repo from "@sitesense/database";
import type { ConnectionSummary, HealthResult, IntegrationProvider, ProviderContext } from "./contract";
import { availableProviders, getProvider } from "./registry";

export class IntegrationError extends Error {
  constructor(message: string, readonly code: "unknown-provider" | "not-available" | "not-found") {
    super(message);
  }
}

function available(providerId: string): IntegrationProvider<any> {
  const p = getProvider(providerId);
  if (!p) throw new IntegrationError(`Unknown integration provider "${providerId}"`, "unknown-provider");
  if (p.kind !== "available") throw new IntegrationError(`${p.name} cannot be connected yet: the adapter is not built. It needs: ${p.requirement}`, "not-available");
  return p;
}

const auditEvent = (ctx: ProviderContext, action: string, target: string, data: Record<string, unknown>) =>
  repo.audit(ctx.db, { workspaceId: ctx.workspaceId, actorKind: ctx.actorId ? "user" : "system", actorId: ctx.actorId ?? "system", action, target, data });

export type ConnectResult =
  | { ok: true; connection: ConnectionSummary; secret?: string }
  | { ok: false; errors: Record<string, string> };

export async function connectProvider(ctx: ProviderContext, providerId: string, input: Record<string, unknown>): Promise<ConnectResult> {
  const p = available(providerId);
  const v = await p.validate(ctx, input);
  if (!v.ok) return v;
  const { connection, secret } = await p.connect(ctx, v.config);
  await auditEvent(ctx, "integration.connect", connection.id, { provider: p.id, label: connection.label });
  return { ok: true, connection, ...(secret ? { secret } : {}) };
}

export async function checkHealth(ctx: ProviderContext, providerId: string, connectionId: string): Promise<HealthResult> {
  const p = available(providerId);
  const h = await p.health(ctx, connectionId);
  if (!h) throw new IntegrationError("Connection not found", "not-found");
  await repo.recordIntegrationHealth(ctx.db, ctx.workspaceId, p.id, connectionId, h);
  return h;
}

export async function setConnectionEnabled(ctx: ProviderContext, providerId: string, connectionId: string, enabled: boolean) {
  const p = available(providerId);
  if (!(await p.setEnabled(ctx, connectionId, enabled))) throw new IntegrationError("Connection not found", "not-found");
  await auditEvent(ctx, enabled ? "integration.enable" : "integration.disable", connectionId, { provider: p.id });
}

export async function revokeConnection(ctx: ProviderContext, providerId: string, connectionId: string) {
  const p = available(providerId);
  if (!(await p.revoke(ctx, connectionId))) throw new IntegrationError("Connection not found", "not-found");
  await repo.deleteIntegrationHealth(ctx.db, ctx.workspaceId, p.id, connectionId);
  await auditEvent(ctx, "integration.revoke", connectionId, { provider: p.id });
}

export interface ProviderOverview {
  provider: IntegrationProvider<any>;
  connections: Array<ConnectionSummary & { health: (HealthResult & { checkedAt: Date }) | null }>;
}

/** Connections of every available provider, with the last recorded health check. */
export async function overview(ctx: ProviderContext): Promise<ProviderOverview[]> {
  const health = await repo.listIntegrationHealth(ctx.db, ctx.workspaceId);
  return Promise.all(availableProviders().map(async (provider) => ({
    provider,
    connections: (await provider.list(ctx)).map((c) => {
      const h = health.find((x) => x.provider === provider.id && x.connectionId === c.id);
      return { ...c, health: h ? { ok: h.ok, state: h.state, detail: h.detail, checkedAt: h.checkedAt } : null };
    }),
  })));
}
