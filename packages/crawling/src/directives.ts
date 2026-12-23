/**
 * Robots directives from <meta name="robots"> and the X-Robots-Tag header. "none" means
 * "noindex, nofollow". Header directives may be scoped to one crawler ("googlebot: noindex"); only
 * unscoped ones and those for the crawler asked about (Googlebot by default) apply.
 */
const VALUED = new Set(["unavailable_after", "max-snippet", "max-image-preview", "max-video-preview"]);

export interface RobotsDirectives { noindex: boolean; nofollow: boolean; tokens: string[] }

function tokens(value: string | null | undefined, bot: string): string[] {
  const out: string[] = [];
  let scope: string | null = null;
  for (const raw of (value ?? "").toLowerCase().split(",")) {
    let part = raw.trim();
    const m = /^([a-z0-9_*-]+)\s*:\s*(.*)$/.exec(part);
    if (m && !VALUED.has(m[1]!)) { scope = m[1]!; part = m[2]!.trim(); }
    if (!part) continue;
    if (scope === null || scope === "*" || scope === bot) out.push(part);
  }
  return out;
}

export function robotsDirectives(metaRobots: string | null | undefined, xRobotsTag?: string | null, bot = "googlebot"): RobotsDirectives {
  const t = [...tokens(metaRobots, "\u0000"), ...tokens(xRobotsTag, bot.toLowerCase())];
  return { tokens: t, noindex: t.includes("noindex") || t.includes("none"), nofollow: t.includes("nofollow") || t.includes("none") };
}
