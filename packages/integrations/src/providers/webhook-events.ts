/** Events a webhook or email connection can subscribe to. Each maps to notifications SiteSense really emits. No server imports: client code uses this. */
export const WEBHOOK_EVENT_CHOICES = [
  { value: "notification.*", label: "All notifications" },
  { value: "notification.action", label: "AutoPilot action results" },
  { value: "notification.approval", label: "Actions waiting for approval" },
  { value: "notification.rank", label: "Search Console position drops" },
] as const;
