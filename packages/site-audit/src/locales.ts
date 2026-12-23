/**
 * Code lists for hreflang validation. Google documents hreflang values as an ISO 639-1 language
 * code, optionally followed by an ISO 15924 script and an ISO 3166-1 alpha-2 region, or "x-default".
 */

/** ISO 639-1 two-letter language codes. */
export const ISO_639_1 = new Set(`
aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu
fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn
ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os
pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw
ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu`.trim().split(/\s+/));

/** ISO 3166-1 alpha-2 country codes (officially assigned). */
export const ISO_3166_1 = new Set(`
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG
CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL
GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA
LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP
NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV
SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.trim().split(/\s+/));

/** Common mistakes with a known correction. */
const REGION_FIXES: Record<string, string> = { UK: "GB" };

export type HreflangProblem = { ok: true } | { ok: false; reason: string; suggestion?: string };

/** Checks one hreflang value. Numeric UN M.49 regions (such as 419) are accepted as written. */
export function checkHreflang(value: string): HreflangProblem {
  const v = value.trim();
  if (v.toLowerCase() === "x-default") return { ok: true };
  if (v.includes("_")) {
    const fixed = v.replace(/_/g, "-");
    return { ok: false, reason: "uses an underscore; hreflang codes are separated by a hyphen", suggestion: checkHreflang(fixed).ok ? fixed : undefined };
  }
  const parts = v.split("-");
  const lang = parts[0]!.toLowerCase();
  if (!ISO_639_1.has(lang)) {
    return { ok: false, reason: lang.length === 3 ? `"${parts[0]}" is a three-letter code; use the ISO 639-1 two-letter code` : `"${parts[0]}" is not an ISO 639-1 language code` };
  }
  let rest = parts.slice(1);
  if (rest[0] && /^[A-Za-z]{4}$/.test(rest[0])) rest = rest.slice(1); // ISO 15924 script, e.g. zh-Hant
  if (rest.length > 1) return { ok: false, reason: "has more parts than language, script and region" };
  const region = rest[0];
  if (region === undefined) return { ok: true };
  if (/^\d{3}$/.test(region)) return { ok: true };
  const up = region.toUpperCase();
  if (!ISO_3166_1.has(up)) {
    const fix = REGION_FIXES[up];
    return { ok: false, reason: `"${region}" is not an ISO 3166-1 alpha-2 region code`, suggestion: fix ? `${lang}-${fix}` : undefined };
  }
  return { ok: true };
}
