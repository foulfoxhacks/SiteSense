/**
 * Validation of everything an isolated plugin sends to the host. The child is untrusted: every
 * message is parsed without prototype keys, checked against a fixed shape and size, and anything
 * else is a protocol violation.
 */
import type { FindingDraft } from "@sitesense/site-audit";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export const CATEGORIES = ["indexability", "links", "metadata", "content", "security", "performance", "accessibility", "international", "structured-data", "crawlability"] as const;

export const LIMITS = {
  /** Longest single protocol line from the child (bytes). */
  maxLine: 4 * 1024 * 1024,
  /** Findings per check per run. */
  maxFindings: 500,
  maxTitle: 300,
  maxRemediation: 2000,
  maxUrls: 200,
  maxUrl: 2048,
  maxEvidence: 16 * 1024,
  maxFingerprint: 200,
  maxChecks: 50,
};

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** JSON.parse that drops prototype-related keys at every level. */
export function parseUntrusted(line: string): unknown {
  return JSON.parse(line, (k, v) => (FORBIDDEN.has(k) ? undefined : v));
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

export type ChildMessage =
  | { t: "ready"; name: string; version: string; checks: Array<{ id: string; category: (typeof CATEGORIES)[number]; title: string }> }
  | { t: "fatal"; error: string; code: string | null }
  | { t: "log"; message: string }
  | { t: "fetch"; id: number; url: string }
  | { t: "result"; id: number; results: Record<string, { ok: true; findings: unknown } | { ok: false; error: string }> };

/** Returns the message or a reason it was refused. */
export function validateMessage(m: unknown): ChildMessage | { violation: string } {
  if (!isPlain(m) || typeof m.t !== "string") return { violation: "not a message object" };
  switch (m.t) {
    case "ready": {
      if (!str(m.name, 100) || !str(m.version, 100) || !Array.isArray(m.checks) || m.checks.length > LIMITS.maxChecks) return { violation: "malformed ready" };
      const checks = [];
      for (const c of m.checks) {
        if (!isPlain(c) || !str(c.id, 60) || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(c.id) || !CATEGORIES.includes(c.category as never) || !str(c.title, LIMITS.maxTitle)) return { violation: "malformed check registration" };
        checks.push({ id: c.id as string, category: c.category as (typeof CATEGORIES)[number], title: c.title as string });
      }
      return { t: "ready", name: m.name, version: m.version, checks };
    }
    case "fatal":
      return { t: "fatal", error: str(m.error, 1000) ? m.error : "unknown error", code: str(m.code, 100) ? m.code : null };
    case "log":
      return str(m.message, 2000) ? { t: "log", message: m.message } : { violation: "malformed log" };
    case "fetch":
      return Number.isSafeInteger(m.id) && str(m.url, LIMITS.maxUrl) ? { t: "fetch", id: m.id as number, url: m.url } : { violation: "malformed fetch" };
    case "result": {
      if (!Number.isSafeInteger(m.id) || !isPlain(m.results)) return { violation: "malformed result" };
      const results: Record<string, { ok: true; findings: unknown } | { ok: false; error: string }> = Object.create(null);
      for (const [k, r] of Object.entries(m.results)) {
        if (!isPlain(r)) return { violation: "malformed result entry" };
        results[k] = r.ok === true ? { ok: true, findings: r.findings } : { ok: false, error: str(r.error, 1000) ? r.error : "check failed" };
      }
      return { t: "result", id: m.id as number, results };
    }
    default:
      return { violation: `unknown message type` };
  }
}

export type PluginFinding = Omit<FindingDraft, "checkId" | "category">;

/** Validates findings returned by an isolated check. Throws with the reason on the first bad one. */
export function validateFindings(v: unknown): PluginFinding[] {
  if (!Array.isArray(v)) throw new Error("returned something other than a list of findings");
  if (v.length > LIMITS.maxFindings) throw new Error(`returned more than ${LIMITS.maxFindings} findings`);
  return v.map((f) => {
    if (!isPlain(f)) throw new Error("returned a malformed finding");
    if (!SEVERITIES.includes(f.severity as never)) throw new Error("returned a malformed finding (severity)");
    if (!str(f.title, LIMITS.maxTitle)) throw new Error("returned a malformed finding (title)");
    if (!Array.isArray(f.affectedUrls) || f.affectedUrls.length > LIMITS.maxUrls || !f.affectedUrls.every((u) => str(u, LIMITS.maxUrl))) throw new Error("returned a malformed finding (affectedUrls)");
    if (f.evidence !== undefined && (!isPlain(f.evidence) || JSON.stringify(f.evidence).length > LIMITS.maxEvidence)) throw new Error("returned a malformed finding (evidence)");
    if (f.remediation !== undefined && !str(f.remediation, LIMITS.maxRemediation)) throw new Error("returned a malformed finding (remediation)");
    if (f.fingerprint !== undefined && !str(f.fingerprint, LIMITS.maxFingerprint)) throw new Error("returned a malformed finding (fingerprint)");
    return {
      severity: f.severity as PluginFinding["severity"],
      title: f.title as string,
      affectedUrls: [...(f.affectedUrls as string[])],
      evidence: (f.evidence as Record<string, unknown> | undefined) ?? {},
      remediation: (f.remediation as string | undefined) ?? "",
      ...(f.fingerprint !== undefined ? { fingerprint: f.fingerprint as string } : {}),
    };
  });
}
