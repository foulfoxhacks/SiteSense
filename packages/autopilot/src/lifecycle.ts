/** Action lifecycle: the only legal status transitions. Anything else is a bug and is rejected. */
export const STATUSES = ["discovered", "proposed", "awaiting_approval", "approved", "queued", "running", "verifying", "succeeded", "failed", "rolled_back", "cancelled", "unsupported"] as const;
export type ActionStatus = (typeof STATUSES)[number];

const T: Record<ActionStatus, ActionStatus[]> = {
  discovered: ["proposed", "cancelled", "unsupported"],
  proposed: ["awaiting_approval", "approved", "cancelled", "unsupported"],
  awaiting_approval: ["approved", "cancelled"],
  approved: ["queued", "cancelled"],
  queued: ["running", "cancelled"],
  running: ["verifying", "failed", "cancelled", "queued"],
  verifying: ["succeeded", "failed"],
  failed: ["queued", "rolled_back"],
  succeeded: ["rolled_back"],
  rolled_back: [],
  cancelled: [],
  unsupported: [],
};

export function canTransition(from: ActionStatus, to: ActionStatus): boolean {
  return T[from].includes(to);
}

export function assertTransition(from: ActionStatus, to: ActionStatus): void {
  if (!canTransition(from, to)) throw new Error(`Illegal action transition ${from} -> ${to}`);
}

export const TERMINAL: ActionStatus[] = ["succeeded", "rolled_back", "cancelled", "unsupported"];
