/**
 * Provenance model. Every metric SiteSense stores or displays carries where it
 * came from, when, how, and how certain it is. UI and reports must render the
 * certainty label; nothing is shown as "verified" unless it was observed.
 */
export const CERTAINTY = ["verified", "estimated", "inferred", "simulated"] as const;
export type Certainty = (typeof CERTAINTY)[number];

export interface Provenance {
  /** System or integration that produced the value, e.g. "sitesense.crawler", "google.search-console". */
  source: string;
  /** ISO timestamp of the observation. */
  observedAt: string;
  /** How it was collected, e.g. "http-fetch", "api", "model". */
  method: string;
  certainty: Certainty;
}

export interface Metric<T = number> {
  name: string;
  value: T;
  unit?: string;
  provenance: Provenance;
}

export function observed<T>(name: string, value: T, source: string, method: string, unit?: string): Metric<T> {
  return { name, value, unit, provenance: { source, observedAt: new Date().toISOString(), method, certainty: "verified" } };
}

/** Explicit representation of a value SiteSense could not obtain. Never substitute a guess. */
export interface Unavailable {
  status: "unavailable";
  reason: string;
  /** What would make it available, e.g. "Connect Google Search Console". */
  remedy?: string;
}

export const unavailable = (reason: string, remedy?: string): Unavailable => ({ status: "unavailable", reason, remedy });
