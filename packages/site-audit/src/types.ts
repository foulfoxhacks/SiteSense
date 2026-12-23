export type Severity = "critical" | "high" | "medium" | "low" | "info";

export interface Finding {
  checkId: string;
  category: "indexability" | "links" | "metadata" | "content" | "security" | "performance" | "accessibility" | "international" | "structured-data" | "crawlability";
  severity: Severity;
  title: string;
  /** Stable key so re-runs can match a finding to its previous occurrence. */
  fingerprint: string;
  affectedUrls: string[];
  evidence: Record<string, unknown>;
  remediation: string;
}

/** A finding before its fingerprint is filled in (the default is check id plus sorted URLs). */
export type FindingDraft = Omit<Finding, "fingerprint"> & { fingerprint?: string };
