/**
 * Structured-data checks for JSON-LD: schema.org vocabulary (unknown or mis-cased @type, missing
 * @context), and the properties Google documents as required or recommended for its rich results.
 *
 * schema.org itself makes no property mandatory. "Required" here always means "required by Google
 * for the named rich result", and each finding links the Google Search Central page it is based on.
 */
import type { StructuredDataItem } from "@sitesense/crawling";
import type { FindingDraft } from "./types";
import { caseFix, isA, nearestType, SCHEMA_TYPES } from "./schema-vocabulary";

const DOCS = "https://developers.google.com/search/docs/appearance/structured-data";

/** One alternative group: the node needs at least one of these properties. */
type Need = string | string[];

interface Rule {
  type: string;
  feature: string;
  docs: string;
  required: Need[];
  recommended?: string[];
  /** Subtypes the rule does not apply to. */
  except?: string[];
  /** Apply only to nodes nested inside a node of this type. */
  within?: string;
}

const RULES: Rule[] = [
  { type: "Product", feature: "product snippets", docs: `${DOCS}/product-snippet`, required: ["name", ["offers", "review", "aggregateRating"]], recommended: ["image", "description"] },
  { type: "Offer", feature: "product snippets", docs: `${DOCS}/product-snippet`, required: [["price", "priceSpecification"]], recommended: ["priceCurrency", "availability"], except: ["AggregateOffer"] },
  { type: "AggregateOffer", feature: "product snippets", docs: `${DOCS}/product-snippet`, required: ["lowPrice", "priceCurrency"] },
  { type: "AggregateRating", feature: "review snippets", docs: `${DOCS}/review-snippet`, required: ["ratingValue", ["ratingCount", "reviewCount"]] },
  { type: "Review", feature: "review snippets", docs: `${DOCS}/review-snippet`, required: ["author", "reviewRating"], except: ["ClaimReview", "EmployerReview", "MediaReview", "Recommendation"] },
  { type: "Article", feature: "article", docs: `${DOCS}/article`, required: [], recommended: ["headline", "image", "datePublished", "author"], except: ["SocialMediaPosting", "DiscussionForumPosting", "Report", "ScholarlyArticle", "MedicalScholarlyArticle", "APIReference", "TechArticle", "SatiricalArticle", "AdvertiserContentArticle"] },
  { type: "BlogPosting", feature: "article", docs: `${DOCS}/article`, required: [], recommended: ["headline", "image", "datePublished", "author"] },
  { type: "BreadcrumbList", feature: "breadcrumb", docs: `${DOCS}/breadcrumb`, required: ["itemListElement"] },
  { type: "FAQPage", feature: "FAQ", docs: `${DOCS}/faqpage`, required: ["mainEntity"] },
  { type: "Question", feature: "FAQ", docs: `${DOCS}/faqpage`, required: ["name", "acceptedAnswer"], within: "FAQPage" },
  { type: "Answer", feature: "FAQ", docs: `${DOCS}/faqpage`, required: ["text"], within: "FAQPage" },
  { type: "Organization", feature: "organization", docs: `${DOCS}/organization`, required: [], recommended: ["name", "url", "logo"], except: ["LocalBusiness"] },
  { type: "LocalBusiness", feature: "local business", docs: `${DOCS}/local-business`, required: ["name", "address"], recommended: ["telephone", "url", "openingHoursSpecification"] },
  { type: "Event", feature: "event", docs: `${DOCS}/event`, required: ["name", "startDate", "location"], recommended: ["endDate", "eventStatus", "image", "description"], except: ["CourseInstance", "PublicationEvent", "BroadcastEvent", "OnDemandEvent", "DeliveryEvent", "UserInteraction", "EventSeries"] },
  { type: "Recipe", feature: "recipe", docs: `${DOCS}/recipe`, required: ["name", "image"], recommended: ["author", "datePublished", "recipeIngredient", "recipeInstructions"] },
  { type: "JobPosting", feature: "job posting", docs: `${DOCS}/job-posting`, required: ["title", "description", "datePosted", "hiringOrganization", ["jobLocation", "jobLocationType"]], recommended: ["validThrough", "employmentType", "baseSalary"] },
  { type: "VideoObject", feature: "video", docs: `${DOCS}/video`, required: ["name", "thumbnailUrl", "uploadDate"], recommended: ["description", "contentUrl", "duration"] },
  { type: "SoftwareApplication", feature: "software app", docs: `${DOCS}/software-app`, required: ["name", "offers", ["aggregateRating", "review"]] },
  { type: "Dataset", feature: "dataset", docs: `${DOCS}/dataset`, required: ["name", "description"] },
];

const DATE_PROPS = ["datePublished", "dateModified", "dateCreated", "startDate", "endDate", "uploadDate", "datePosted", "validThrough", "validFrom", "priceValidUntil"];
const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?)?$/;

type Node = Record<string, unknown>;

const isObj = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v);
const present = (v: unknown) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

/** "schema:Product" and "https://schema.org/Product" are both Product; types from other vocabularies return null. */
export function schemaTypeName(raw: string): string | null {
  const t = raw.trim();
  const m = /^(?:https?:\/\/schema\.org\/|schema:)(.+)$/i.exec(t);
  if (m) return m[1]!;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
  return t;
}

const typesOf = (n: Node) => ([] as unknown[]).concat(n["@type"] ?? []).filter((x): x is string => typeof x === "string");
const contextOk = (c: unknown) => c !== undefined && JSON.stringify(c).toLowerCase().includes("schema.org");

/** Every node with an @type, depth-first, with the schema.org types of the nodes around it. */
function walk(root: unknown, visit: (n: Node, ancestors: string[]) => void, ancestors: string[] = []) {
  if (Array.isArray(root)) { root.forEach((x) => walk(x, visit, ancestors)); return; }
  if (!isObj(root)) return;
  if (root["@type"] !== undefined) visit(root, ancestors);
  const inner = [...ancestors, ...typesOf(root).map(schemaTypeName).filter((x): x is string => x !== null)];
  for (const [k, v] of Object.entries(root)) if (k !== "@context") walk(v, visit, inner);
}

function missingNeeds(n: Node, needs: Need[]): string[] {
  const out: string[] = [];
  for (const need of needs) {
    const alts = Array.isArray(need) ? need : [need];
    if (!alts.some((p) => present(n[p]))) out.push(alts.join(" or "));
  }
  return out;
}

const snippet = (n: Node) => JSON.stringify(n).slice(0, 200);

/** Checks the JSON-LD blocks of one page. Unparsable blocks and blocks without @type are reported elsewhere. */
export function checkStructuredData(url: string, items: StructuredDataItem[]): FindingDraft[] {
  const out: FindingDraft[] = [];
  const unknown = new Map<string, { suggestion?: string }>();
  const miscased = new Map<string, string>();
  const missing = new Map<string, { type: string; feature: string; docs: string; properties: Set<string>; snippet: string }>();
  const recommended = new Map<string, { type: string; feature: string; docs: string; properties: Set<string> }>();
  const badDates = new Map<string, string>();
  let contextMissing = 0;

  for (const item of items) {
    if (!item.valid) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(item.raw); } catch { continue; }
    const roots = Array.isArray(parsed) ? parsed : [parsed];
    for (const r of roots) {
      if (!isObj(r)) continue;
      const usesBareTypes = (() => { let bare = false; walk(r, (n) => { for (const t of typesOf(n)) if (!/^[a-z][a-z0-9+.-]*:/i.test(t)) bare = true; }); return bare; })();
      if (usesBareTypes && !contextOk(r["@context"])) contextMissing++;
    }

    walk(parsed, (n, ancestors) => {
      const names = typesOf(n).map(schemaTypeName).filter((x): x is string => x !== null);
      for (const t of names) {
        if (SCHEMA_TYPES.has(t)) continue;
        const fix = caseFix(t);
        if (fix) miscased.set(t, fix);
        else unknown.set(t, { suggestion: nearestType(t) });
      }
      const known = names.filter((t) => SCHEMA_TYPES.has(t));
      for (const rule of RULES) {
        const t = known.find((k) => isA(k, rule.type) && !(rule.except ?? []).some((e) => isA(k, e)));
        if (!t) continue;
        // A Question or Answer is only checked inside an FAQPage; elsewhere (QAPage, comments) other rules apply.
        if (rule.within && !ancestors.some((a) => SCHEMA_TYPES.has(a) && isA(a, rule.within!))) continue;
        const miss = missingNeeds(n, rule.required);
        if (miss.length) {
          const key = `${t}|${rule.type}`;
          const m = missing.get(key) ?? { type: t, feature: rule.feature, docs: rule.docs, properties: new Set<string>(), snippet: snippet(n) };
          miss.forEach((p) => m.properties.add(p));
          missing.set(key, m);
        }
        const rec = (rule.recommended ?? []).filter((p) => !present(n[p]));
        if (rec.length) {
          const key = `${t}|${rule.type}`;
          const m = recommended.get(key) ?? { type: t, feature: rule.feature, docs: rule.docs, properties: new Set<string>() };
          rec.forEach((p) => m.properties.add(p));
          recommended.set(key, m);
        }
      }
      for (const p of DATE_PROPS) {
        const v = n[p];
        if (typeof v === "string" && !ISO_DATE.test(v.trim())) badDates.set(`${known[0] ?? names[0] ?? "?"}.${p}`, v.slice(0, 80));
      }
      if (known.some((t) => isA(t, "BreadcrumbList"))) checkBreadcrumb(url, n, out);
    });
  }

  if (contextMissing) out.push({ checkId: "schema.context-missing", category: "structured-data", severity: "medium", title: "JSON-LD without a schema.org @context", affectedUrls: [url], evidence: { blocks: contextMissing }, remediation: "Add \"@context\": \"https://schema.org\" to each top-level JSON-LD object; without it the types are not read as schema.org types." });
  for (const [t, fix] of miscased) out.push({ checkId: "schema.type-case", category: "structured-data", severity: "medium", title: `@type "${t}" has the wrong letter case`, affectedUrls: [url], evidence: { type: t, expected: fix }, fingerprint: `schema.type-case:${url}:${t}`, remediation: `schema.org type names are case-sensitive. Use "${fix}".` });
  for (const [t, { suggestion }] of unknown) out.push({
    checkId: "schema.unknown-type", category: "structured-data", severity: "low", title: `@type "${t}" is not a schema.org type SiteSense knows`, affectedUrls: [url],
    evidence: { type: t, ...(suggestion ? { didYouMean: suggestion } : {}), vocabulary: `SiteSense's built-in list of ${SCHEMA_TYPES.size} schema.org types, a subset of the vocabulary` },
    fingerprint: `schema.unknown-type:${url}:${t}`,
    remediation: suggestion ? `Check the spelling; did you mean "${suggestion}"? Confirm the type exists at https://schema.org/${suggestion}.` : `Confirm the type exists at https://schema.org/${encodeURIComponent(t)}. Search engines ignore types they do not recognise.`,
  });
  for (const m of missing.values()) out.push({
    checkId: "schema.missing-required", category: "structured-data", severity: "medium", title: `${m.type} is missing properties Google requires for ${m.feature} rich results`, affectedUrls: [url],
    evidence: { type: m.type, missing: [...m.properties], reference: m.docs, snippet: m.snippet }, fingerprint: `schema.missing-required:${url}:${m.type}:${[...m.properties].sort().join(",")}`,
    remediation: `Add ${[...m.properties].join(", ")}. Without them the page is not eligible for ${m.feature} rich results (see ${m.docs}).`,
  });
  for (const m of recommended.values()) out.push({
    checkId: "schema.missing-recommended", category: "structured-data", severity: "info", title: `${m.type} lacks properties Google recommends`, affectedUrls: [url],
    evidence: { type: m.type, missing: [...m.properties], reference: m.docs }, fingerprint: `schema.missing-recommended:${url}:${m.type}`,
    remediation: `Consider adding ${[...m.properties].join(", ")} if they apply; they can improve how ${m.feature} results appear (see ${m.docs}).`,
  });
  for (const [where, value] of badDates) out.push({ checkId: "schema.invalid-date", category: "structured-data", severity: "low", title: `${where} is not an ISO 8601 date`, affectedUrls: [url], evidence: { property: where, value }, fingerprint: `schema.invalid-date:${url}:${where}`, remediation: "Write dates as ISO 8601, for example 2026-12-23 or 2026-12-23T09:30:00+01:00." });
  return out;
}

function checkBreadcrumb(url: string, n: Node, out: FindingDraft[]) {
  const items = ([] as unknown[]).concat(n.itemListElement ?? []).filter(isObj);
  if (!items.length) return;
  const problems: string[] = [];
  const positions = items.map((i) => (typeof i.position === "string" && /^\d+$/.test(i.position) ? Number(i.position) : i.position));
  if (positions.some((p) => typeof p !== "number" || !Number.isInteger(p))) problems.push("every ListItem needs an integer position");
  else {
    const sorted = [...(positions as number[])].sort((a, b) => a - b);
    if (sorted.some((p, i) => p !== i + 1)) problems.push(`positions should run 1, 2, 3, ...; found ${(positions as number[]).join(", ")}`);
  }
  const hasName = (i: Node) => present(i.name) || (isObj(i.item) && present(i.item.name));
  if (items.some((i) => !hasName(i))) problems.push("every ListItem needs a name");
  // The last item may omit `item` (it is the current page); the others need it.
  const byPos = [...items].sort((a, b) => Number(a.position) - Number(b.position));
  if (byPos.slice(0, -1).some((i) => !present(i.item))) problems.push("every ListItem except the last needs an item URL");
  if (problems.length) out.push({ checkId: "schema.breadcrumb-invalid", category: "structured-data", severity: "medium", title: "BreadcrumbList items are incomplete", affectedUrls: [url], evidence: { problems, items: items.length, reference: `${DOCS}/breadcrumb` }, fingerprint: `schema.breadcrumb-invalid:${url}`, remediation: `Fix the breadcrumb: ${problems.join("; ")}.` });
}
