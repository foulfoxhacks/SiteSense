import "server-only";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface RecoveryStatus {
  updatedAt: string;
  processes: Array<{ name: string; pid: number | null; running: boolean; circuit: string; restartsInWindow: number; lastProbe: { ok: boolean; at: string; detail: string } | null; uptimeSec: number }>;
  openIncidents: Array<{ id: string; component: string; severity: string; status: string; title: string }>;
}

export interface RecoveryIncident {
  id: string; component: string; severity: string; status: string; title: string; openedAt: string; resolvedAt?: string; summary?: string;
  evidence: Array<{ at: string; detail: string }>; recoveryActions: Array<{ at: string; action: string; ok: boolean }>;
}

const dir = () => resolve(process.env.SITESENSE_DATA_DIR ?? ".sitesense-data", "recovery");

/** The supervisor writes these files independently of the database, so they stay readable during DB outages. */
export function readRecoveryStatus(): RecoveryStatus | null {
  const f = resolve(dir(), "status.json");
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; }
}

export function readIncidents(limit = 50): RecoveryIncident[] {
  const f = resolve(dir(), "incidents.jsonl");
  if (!existsSync(f)) return [];
  const latest = new Map<string, RecoveryIncident>();
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const i = JSON.parse(line) as RecoveryIncident; latest.set(i.id, i); } catch { /* skip torn line */ }
  }
  return [...latest.values()].sort((a, b) => b.openedAt.localeCompare(a.openedAt)).slice(0, limit);
}
