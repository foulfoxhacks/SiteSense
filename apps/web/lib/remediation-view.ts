/**
 * What the app and the API show about a remediation's site-level verification and its preview's
 * persistent state (Phase E3). Pure functions, so the page and the API say the same thing and tests can
 * check the wording. Server internals (folders, worker ids, hosts, the stored before-state) stay out.
 */
import type { PreviewRow } from "@sitesense/database";

export type PreviewRecord = PreviewRow & { leaseValid: boolean; pastExpiry: boolean };

/** One word for where a preview stands, as a person would read it. */
export type PreviewState = "queued" | "building" | "ready" | "holder-lost" | "expired" | "failed" | "closed" | "unsupported";

export interface PublicPreview {
  id: string;
  state: PreviewState;
  status: string;
  /** served (a running copy) or source (frameworks previewed from their source); null until a worker has looked at the project. */
  kind: string | null;
  /** The preview's address, only while it is served and has not expired. */
  url: string | null;
  expiresAt: string;
  /** How many times another worker took this preview over after its holder stopped renewing it. */
  adoptions: number;
  /** Fencing token: rises each time a worker takes the preview (build, retry or takeover). */
  generation: number;
  /** Whether the worker serving it renewed its lease in time. */
  holderAlive: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  description: string;
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export function previewState(p: PreviewRecord): PreviewState {
  if (p.status === "ready" && p.pastExpiry) return "expired";
  // No live holder, or a new holder that has not served its copy yet (the address is cleared at takeover).
  if (p.status === "ready" && p.kind === "served" && (!p.leaseValid || !p.url)) return "holder-lost";
  return p.status as PreviewState;
}

const STATE_TEXT: Record<PreviewState, string> = {
  queued: "Waiting for a worker to build the preview.",
  building: "A worker is copying the project, applying the change to the copy and auditing it.",
  ready: "The preview is served by a worker that is renewing it.",
  "holder-lost": "The worker serving the preview stopped renewing it (restarted or stopped). Another worker re-adopts it or builds it again from the project; the address may change.",
  expired: "The preview reached its time limit; its server is closed and the copy is deleted.",
  failed: "The preview failed.",
  closed: "The preview was replaced or closed.",
  unsupported: "A preview is not available for this kind of site.",
};

export function publicPreview(p: PreviewRecord): PublicPreview {
  const state = previewState(p);
  const taken = p.adoptions > 0 ? ` It was taken over by another worker ${p.adoptions === 1 ? "once" : `${p.adoptions} times`}.` : "";
  return {
    id: p.id, state, status: p.status, kind: p.kind,
    url: state === "ready" || state === "holder-lost" ? p.url ?? null : null,
    expiresAt: iso(p.expiresAt)!, adoptions: p.adoptions, generation: p.generation, holderAlive: p.leaseValid,
    error: p.error ?? null, createdAt: iso(p.createdAt)!, updatedAt: iso(p.updatedAt)!, closedAt: iso(p.closedAt),
    description: `${STATE_TEXT[state]}${state === "failed" && p.error ? ` ${p.error}` : ""}${taken}`,
  };
}

/** The stored verification without the bulky before-state kept only for a resumed job. */
export function publicVerification(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object") return null;
  const { siteBefore: _b, ...rest } = v as Record<string, unknown>;
  return rest;
}

export type Brief = { checkId: string; severity: string; title: string; urls: string[] };
export interface SiteVerification {
  status: "checked" | "not-run";
  reason?: string;
  pages?: number;
  truncated?: number;
  byReason?: Record<string, number>;
  linkersFrom?: string | null;
  urls?: Array<{ url: string; reasons: string[] }>;
  attempts?: number;
  requests?: number;
  delayMs?: number;
  findingsBefore?: number;
  findingsAfter?: number;
  regressionsOnChanged?: Brief[];
  regressionsElsewhere?: Brief[];
  introducedElsewhere?: Brief[];
  narrowed?: Brief[];
  resolved?: Brief[];
  revealed?: Brief[];
}

export const SCOPE_REASON_TEXT: Record<string, string> = {
  start: "home page", changed: "changed", canonical: "canonical target", hreflang: "hreflang alternate", "link-target": "linked from a changed page",
  linker: "links to a changed page", sitemap: "in the sitemap", "same-title": "shares a title", "same-description": "shares a description",
};

/** One sentence on how far the site-level check reached, including what it left out. */
export function siteScopeSentence(s: SiteVerification): string {
  if (s.status !== "checked") return `Other pages were not checked: ${s.reason ?? "no reason recorded"}`;
  const parts = Object.entries(s.byReason ?? {}).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${SCOPE_REASON_TEXT[k] ?? k}`);
  const links = s.linkersFrom ? "Pages linking to the changed pages come from the latest crawl." : "No completed crawl was available, so pages linking to the changed pages were not known.";
  const cut = s.truncated ? ` ${s.truncated} more neighbouring page${s.truncated === 1 ? " was" : "s were"} left out (limit ${s.pages}).` : "";
  return `Audited ${s.pages} page${s.pages === 1 ? "" : "s"} around the change before and after writing (${parts.join(", ") || "none"}; a page may count for several reasons). ${s.requests ?? 0} requests after the change, ${s.delayMs ?? 0} ms apart; pages robots.txt disallows were not fetched. ${links}${cut}`;
}
