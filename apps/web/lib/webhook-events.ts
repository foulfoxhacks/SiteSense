/** Events a webhook can subscribe to from the UI. Each maps to notifications SiteSense really emits. */
export const WEBHOOK_EVENT_CHOICES = [
  { value: "notification.*", label: "All notifications" },
  { value: "notification.action", label: "AutoPilot action results" },
  { value: "notification.approval", label: "Actions waiting for approval" },
] as const;
