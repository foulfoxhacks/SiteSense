import type { SocialPostStatus } from "@sitesense/database";

export const STATUS_TEXT: Record<SocialPostStatus, string> = {
  draft: "draft", in_review: "waiting for approval", rejected: "rejected", scheduled: "approved, scheduled", publishing: "publishing", published: "published", failed: "not published", cancelled: "cancelled",
};
