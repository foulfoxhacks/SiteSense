import type { RemediationStatus } from "@sitesense/database";

export const REMEDIATION_STATUS_TEXT: Record<RemediationStatus, string> = {
  awaiting_approval: "Waiting for approval", denied: "Denied by policy", rejected: "Rejected", approved: "Approved, queued", applying: "Applying",
  verifying: "Verifying", applied: "Applied and verified", rolling_back: "Rolling back", rolled_back: "Rolled back", failed: "Failed", cancelled: "Cancelled",
};

export const REMEDIATION_ACTION_TEXT: Record<string, string> = {
  "remediation.propose": "proposed", "remediation.approve": "approved", "remediation.reject": "rejected", "remediation.cancel": "cancelled", "remediation.cancel-requested": "asked to stop",
  "remediation.apply-start": "started applying", "remediation.written": "wrote the change", "remediation.verifying": "started verifying", "remediation.applied": "verified: applied",
  "remediation.rolled-back": "rolled back", "remediation.rollback-request": "asked for a rollback", "remediation.rollback-refused": "refused the rollback", "remediation.rollback-failed": "rollback failed",
  "remediation.failed": "failed", "remediation.cancelled": "cancelled while applying", "remediation.refused": "refused: no valid approval for this plan", "remediation.abandoned": "interrupted", "remediation.preview-request": "asked for a preview on a copy",
  "remediation.rollback-unsupported": "found new problems; this connection cannot roll back, so the change stays on the site", "remediation.preview-adopted": "took over the preview after its worker stopped",
};
