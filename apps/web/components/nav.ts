export interface NavItem { href: string; label: string; }
export interface NavGroup { label: string; items: NavItem[]; }

/** Only modules that are implemented appear here. Everything else is listed honestly on /app/capabilities. */
export const NAV: NavGroup[] = [
  { label: "Overview", items: [
    { href: "/app", label: "Dashboard" },
    { href: "/app/priorities", label: "Priorities" },
    { href: "/app/activity", label: "Activity" },
  ] },
  { label: "Web", items: [
    { href: "/app/websites", label: "Websites" },
    { href: "/app/crawls", label: "Crawl explorer" },
    { href: "/app/audit", label: "Technical audit" },
    { href: "/app/duplicates", label: "Duplicate content" },
    { href: "/app/links", label: "Internal links" },
  ] },
  { label: "Intelligence", items: [
    { href: "/app/keywords", label: "Keywords" },
    { href: "/app/rankings", label: "Rankings" },
    { href: "/app/competitors", label: "Competitors" },
    { href: "/app/backlinks", label: "Backlinks" },
    { href: "/app/answers", label: "Answer readiness" },
  ] },
  { label: "Growth", items: [
    { href: "/app/conversions", label: "Conversions" },
    { href: "/app/content", label: "Content drafts" },
    { href: "/app/developer", label: "Developer growth" },
    { href: "/app/publish", label: "PublishPilot" },
  ] },
  { label: "Automation", items: [
    { href: "/app/automation", label: "AutoPilot" },
    { href: "/app/automation/policies", label: "Policies & budgets" },
    { href: "/app/remediation", label: "Remediation" },
  ] },
  { label: "Operations", items: [
    { href: "/app/operations", label: "Health & recovery" },
  ] },
  { label: "Settings", items: [
    { href: "/app/account", label: "Account security" },
    { href: "/app/settings/members", label: "Members" },
    { href: "/app/settings/api-keys", label: "API keys" },
    { href: "/app/settings/webhooks", label: "Webhooks" },
    { href: "/app/settings/email", label: "Email" },
    { href: "/app/settings/search-console", label: "Search Console" },
    { href: "/app/settings/ai", label: "AI" },
    { href: "/app/settings/chat", label: "Discord and Telegram" },
    { href: "/app/settings/integrations", label: "Integrations" },
    { href: "/app/capabilities", label: "Capabilities" },
  ] },
];
