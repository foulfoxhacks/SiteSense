/**
 * The capability matrix: for every adapter and every typed operation, whether the adapter can
 * perform it (supported), can perform it only in some project layouts (partial, with the condition),
 * or never (unsupported, with the reason). Each adapter declares its row next to its code, and tests
 * check that the declared row matches what the adapter's plan() actually does.
 *
 * No Node dependencies, so the web UI can import it.
 */
import type { Refusal } from "./contract";
import { PATCH_KINDS, type PatchKind, type PatchOp } from "./ops";

export const CAPABILITY_LEVELS = ["supported", "partial", "unsupported"] as const;
export type CapabilityLevel = (typeof CAPABILITY_LEVELS)[number];

export interface Capability {
  level: CapabilityLevel;
  /** For supported: what is edited. For partial: when it works and when it is refused. For unsupported: why. */
  note: string;
}

export type CapabilityMatrix = Record<PatchKind, Capability>;

export const supported = (note: string): Capability => ({ level: "supported", note });
export const partial = (note: string): Capability => ({ level: "partial", note });
export const unsupported = (note: string): Capability => ({ level: "unsupported", note });

/** Operations an adapter with this matrix can ever perform (supported or partial). */
export function supportsOf(m: CapabilityMatrix): PatchKind[] {
  return PATCH_KINDS.filter((k) => m[k].level !== "unsupported");
}

/** The row for an adapter that did not declare one (a plugin): nothing is claimed. */
export function undeclaredMatrix(supports: readonly PatchKind[] = []): CapabilityMatrix {
  return Object.fromEntries(PATCH_KINDS.map((k) => [k, supports.includes(k)
    ? partial("Declared by the plugin without details; SiteSense has not checked it.")
    : unsupported("Not declared by the plugin.")])) as CapabilityMatrix;
}

export const CAPABILITY_LABELS: Record<CapabilityLevel, string> = { supported: "Supported", partial: "Partial", unsupported: "Not supported" };

/** Reason used by every source-level adapter for changes that live in component markup it does not own. */
export const NOT_IN_CODE = "SiteSense does not rewrite code or components.";

/**
 * Splits operations into those the adapter may attempt and refusals (with the matrix's reason) for
 * those it never performs. Every adapter's plan() starts with this, so an operation marked
 * unsupported can never reach an edit function.
 */
export function splitByCapability(ops: PatchOp[], m: CapabilityMatrix): { allowed: PatchOp[]; refused: Refusal[] } {
  const allowed: PatchOp[] = [], refused: Refusal[] = [];
  for (const op of ops) {
    const c = m[op.kind];
    if (!c || c.level === "unsupported") refused.push({ op, reason: c ? c.note : `Unknown change type ${String(op.kind)}.` });
    else allowed.push(op);
  }
  return { allowed, refused };
}
