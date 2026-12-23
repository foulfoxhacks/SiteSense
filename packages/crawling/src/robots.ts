/**
 * robots.txt parser following RFC 9309: group selection by most specific
 * user-agent, longest-match Allow/Disallow with "*" and "$" support, Allow wins ties.
 */
export interface RobotsGroup {
  agents: string[];
  rules: Array<{ allow: boolean; pattern: string }>;
  crawlDelay?: number;
}

export interface Robots {
  groups: RobotsGroup[];
  sitemaps: string[];
  /** Raw issues found while parsing, surfaced by the audit as robots.txt validation findings. */
  issues: string[];
}

export function parseRobots(text: string): Robots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  const issues: string[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) return;
    const idx = line.indexOf(":");
    if (idx < 0) {
      issues.push(`Line ${i + 1}: missing ':' separator`);
      return;
    }
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      return;
    }
    lastWasAgent = false;
    if (key === "sitemap") {
      sitemaps.push(value);
      return;
    }
    if (!current) {
      issues.push(`Line ${i + 1}: '${key}' outside any user-agent group`);
      return;
    }
    if (key === "allow" || key === "disallow") {
      if (value === "" && key === "disallow") return; // "Disallow:" = allow all
      current.rules.push({ allow: key === "allow", pattern: value });
    } else if (key === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
      else issues.push(`Line ${i + 1}: invalid crawl-delay '${value}'`);
    } else {
      issues.push(`Line ${i + 1}: unknown directive '${key}'`);
    }
  });
  return { groups, sitemaps, issues };
}

function selectGroup(robots: Robots, userAgent: string): RobotsGroup | undefined {
  const ua = userAgent.toLowerCase();
  let best: RobotsGroup | undefined;
  let bestLen = -1;
  for (const g of robots.groups) {
    for (const a of g.agents) {
      if (a !== "*" && ua.includes(a) && a.length > bestLen) {
        best = g;
        bestLen = a.length;
      }
    }
  }
  return best ?? robots.groups.find((g) => g.agents.includes("*"));
}

function patternToRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp("^" + body + (anchored ? "$" : ""));
}

export function isAllowed(robots: Robots, url: string, userAgent: string): boolean {
  const g = selectGroup(robots, userAgent);
  if (!g) return true;
  const u = new URL(url);
  const path = u.pathname + u.search;
  let verdict: { allow: boolean; len: number } | null = null;
  for (const r of g.rules) {
    if (patternToRegex(r.pattern).test(path)) {
      const len = r.pattern.length;
      if (!verdict || len > verdict.len || (len === verdict.len && r.allow)) verdict = { allow: r.allow, len };
    }
  }
  return verdict ? verdict.allow : true;
}

export function crawlDelay(robots: Robots, userAgent: string): number | undefined {
  return selectGroup(robots, userAgent)?.crawlDelay;
}
