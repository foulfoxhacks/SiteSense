# Audit checks: indexability, hreflang and structured data

SiteAudit runs about 65 deterministic checks on every crawl. Each finding has evidence taken from the crawl, a severity and a fix. This page lists the indexability, hreflang and structured-data checks. The other checks (status codes, redirects, metadata, links, security, content, performance indicators) are listed in the app under Audit.

## How SiteSense reads robots directives

- Sources: `<meta name="robots">` and the `X-Robots-Tag` response header.
- `none` means `noindex, nofollow`.
- A header directive scoped to one crawler (`otherbot: noindex`) applies only to that crawler. The audit judges pages as Googlebot sees them.
- Canonical and hreflang targets on the same site are fetched even when no page links to them, so their status is known. They count against the crawl's page budget, and robots.txt applies to them like any other page. Such pages show "reference" as how they were found.

## Canonicals

| Check | Severity | When |
|---|---|---|
| `canonical.conflicting` | high | Several canonical tags name different URLs. |
| `canonical.invalid` | high | The canonical URL cannot be parsed. |
| `canonical.relative` | low | The canonical URL is relative. |
| `canonical.non-200` | high | The canonical target redirects or returns an error. |
| `canonical.robots-blocked` | high | robots.txt blocks the canonical target. |
| `canonical.to-noindex` | high | The canonical target is noindex. |
| `canonical.chain` | medium | The canonical target names yet another URL as canonical. |
| `canonical.loop` | high | Two pages name each other as canonical. |
| `canonical.noindex-conflict` | medium | A noindex page (meta tag or header) also has a canonical to another URL. |
| `canonical.cross-domain` | info | The canonical is on another host. That is correct for syndicated copies. |

## Sitemap and robots

| Check | Severity | When |
|---|---|---|
| `sitemap.robots-blocked` | high | A sitemap URL is blocked by robots.txt. |
| `sitemap.noindex` | high | A sitemap URL is noindex. |
| `sitemap.redirect` | medium | A sitemap URL redirects. |
| `sitemap.canonicalized` | medium | A sitemap URL has a canonical to another URL. |
| `indexability.homepage-noindex` | critical | The start page is noindex. |

## hreflang

Codes must be an ISO 639-1 language, optionally an ISO 15924 script, optionally an ISO 3166-1 alpha-2 region (or a numeric UN M.49 region such as `419`), or `x-default`.

| Check | Severity | When |
|---|---|---|
| `hreflang.invalid-code` | medium | The code is not valid, for example `en-UK` (suggests `en-GB`), `en_GB` or `eng`. |
| `hreflang.no-return` | medium | The alternate does not link back. |
| `hreflang.bad-target` | medium | The alternate redirects, returns an error, is blocked by robots.txt, is noindex or is canonicalized elsewhere. |
| `hreflang.duplicate-code` | medium | One code names several URLs. |
| `hreflang.missing-self` | low | The set does not include the page itself. |
| `hreflang.no-x-default` | info | Pages with hreflang have no `x-default`. Optional. |

## Structured data (JSON-LD)

schema.org does not make any property mandatory. "Required" below means required by Google for a rich result. Each finding links the Google Search Central page it is based on, so you can confirm it there. SiteSense knows about 850 schema.org types. A type outside that list is reported as unknown to SiteSense, which does not mean it is invalid.

| Check | Severity | When |
|---|---|---|
| `schema.invalid-json` | high | The JSON does not parse. |
| `schema.no-type` | medium | No `@type`. |
| `schema.context-missing` | medium | A top-level object has no schema.org `@context`. |
| `schema.type-case` | medium | The type is a known type with the wrong letter case, such as `product`. |
| `schema.unknown-type` | low | The type is not in SiteSense's list. A close match is suggested if there is one. |
| `schema.missing-required` | medium | Google's required properties are missing. Covered types: Product, Offer, AggregateOffer, AggregateRating, Review, BreadcrumbList, FAQPage (and its Questions and Answers), LocalBusiness and its subtypes, Event, Recipe, JobPosting, VideoObject, SoftwareApplication, Dataset. |
| `schema.missing-recommended` | info | Google's recommended properties are missing (Product, Article, BlogPosting, Organization, LocalBusiness, Event, Recipe, JobPosting, VideoObject). |
| `schema.invalid-date` | low | A date property is not ISO 8601. |
| `schema.breadcrumb-invalid` | medium | Breadcrumb positions are not 1, 2, 3, ..., or items lack a name or URL. |

Not checked: microdata and RDFa, value types of properties, and Google's content policies.
