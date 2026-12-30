# Framework adapters

An adapter lets SiteSense read and change one kind of website. Adapters only perform **typed
changes**; there is no "write this file" or "run this command" operation.

| Change | What it does |
|---|---|
| `set-title` | Sets the page title |
| `set-meta-description` | Sets the meta description |
| `set-canonical` | Sets the canonical URL (absolute http/https only) |
| `set-robots-meta` | Sets the robots meta tag (known directives only, e.g. `index, follow`) |
| `add-json-ld` | Adds one JSON-LD object (`@context` https://schema.org and an `@type` required) |
| `set-image-alt` | Sets the alt text of every image with a given `src` |
| `replace-link` | Points every link to a URL somewhere else |
| `set-robots-txt` | Replaces robots.txt |
| `set-sitemap` | Replaces sitemap.xml with a list of URLs |
| `set-redirect` | Adds or replaces one redirect: `from` (a path, not `/`), `to` (a path or absolute URL), `status` 301, 302, 307 or 308 |
| `set-header` | Sets one response header on a path (`/exact` or `/prefix/*`). Only these headers: `X-Robots-Tag` (robots directives only), `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy`, `Content-Security-Policy` |

Every change is planned as exact edits: the target (a file or a WordPress field), the content
before and the content after. Nothing is written unless every target still holds exactly the
"before" content. If a write fails part-way, the edits already made are reverted. Rollback writes
the "before" content back under the same check.

## Capability matrix

Each adapter declares, for every change, whether it is **supported** (always, when the page or
file exists), **partial** (only under the conditions given; otherwise refused with the reason) or
**not supported** (always refused, with the reason). The planner refuses unsupported changes
before reading anything, using the same text.

The full matrix, with the condition for every cell, is:

- in the app: Remediation → "what each adapter can change" (`/app/remediation/adapters`);
- in the API: `GET /api/v1/adapters` (scope `project.read`), which returns one row per registered
  adapter, plugins included (a plugin that declares nothing shows every change as partial, "not
  declared by the plugin");
- in code: `adapterCapabilityMatrix()` and `capabilitiesOf(kind)` from `@sitesense/adapters`.

| Change | Static | Next.js | Astro | Nuxt | SvelteKit | Express | Cloudflare | WordPress |
|---|---|---|---|---|---|---|---|---|
| set-title | yes | partial | partial | partial | partial | partial | partial | partial |
| set-meta-description | yes | partial | partial | partial | partial | partial | partial | partial |
| set-canonical | yes | partial | partial | partial | partial | partial | partial | partial |
| set-robots-meta | yes | partial | partial | partial | partial | partial | partial | partial |
| add-json-ld | yes | no | no | no | no | partial | partial | no |
| set-image-alt | yes | no | partial | partial | partial | partial | partial | partial |
| replace-link | yes | no | partial | partial | partial | partial | partial | partial |
| set-robots-txt | yes | partial | partial | partial | partial | partial | yes | no |
| set-sitemap | yes | partial | partial | partial | partial | partial | yes | no |
| set-redirect | no | partial | partial | partial | no | no | yes | no |
| set-header | no | partial | no | partial | no | no | yes | no |

What the local adapters have in common:

- They edit **source files** with minimal diffs: only the characters of the value change.
  JavaScript and TypeScript (pages, `next.config`, `astro.config`, `nuxt.config`, `robots.ts`,
  `sitemap.ts`) are parsed with the TypeScript compiler; templates (`.astro`, `.svelte`, `.vue`)
  are edited with every `{…}` expression and every script or style body masked, and any edit that
  would remove or split an expression is refused.
- They never run project code, builds or package managers. A value that is computed in code (a
  variable, a template string, a function call, a spread) is refused, not guessed.
- Dynamic routes (`[slug]`, `[...path]`) are refused: one file serves many URLs.
- A robots.txt or sitemap that the project generates (an endpoint, a module, a `+server` route)
  is refused, so a static file never shadows or loses to generated output.
- Framework changes take effect when the project is rebuilt and deployed; SiteSense does not build
  or deploy. Use "verify on the live site" only where the folder is what the website serves.

## Static HTML

A folder of `.html` files: a hand-written site or a git working copy. Paths map to files like most
static hosts: `/` → `index.html`, `/about` → `about.html` or `about/index.html`, `/blog/` →
`blog/index.html`. The nine page and site-file changes are supported; redirects and headers are not
(a folder has no server configuration: use the Cloudflare adapter for `_redirects`/`_headers`). Edits replace only the characters of the tag or
attribute being changed; comments and formatting stay as they are. A page without an explicit
`<head>…</head>` in its source is refused.

If the folder is the output of a build (a static site generator), the next build overwrites the
change: point SiteSense at hand-written sources only.

## Next.js

A local project folder with `next` in `package.json`. App Router only.

- **Page metadata**: `title` (or `title.absolute`), `description`, `robots` (plain text) and
  `alternates.canonical` in `export const metadata = { … }`, or in the object that
  `generateMetadata` returns when the function has a single `return { … }`. A page with no metadata
  gets `export const metadata` appended.
- **robots.txt / sitemap.xml**: a static file (`app/` or `public/`), or `app/robots.ts` /
  `app/sitemap.ts` when they return a literal object or array. Existing sitemap entries for URLs
  that stay keep their text (`lastModified`, `priority`); new URLs are added as `{ url }`.
- **Redirects and headers**: `redirects()` and `headers()` in `next.config.{js,mjs,ts}` when they
  return an array literal (added when absent; `next.config.mjs` is created when there is no config).
  A redirect becomes `{ source, destination, statusCode }`; `/a/*` becomes `/a/:path*`.
- **Refuses, with the reason**: client components (`"use client"`), computed values (templates,
  variables, `title: { default, template }`), spreads, Pages Router pages, dynamic routes,
  `robots.ts` or `sitemap.ts` that compute their result, a config with `basePath`, `i18n` or
  `output: "export"` (redirects and headers do not apply or need prefixes), a computed config,
  and anything inside JSX (alt text, links, JSON-LD). A config wrapped in a plugin function
  (`withX({ … })`) is edited inside the call, with a note.

## Astro

`astro` in `package.json`. Pages in `src/pages/*.astro`.

- `<title>`, meta description, canonical and robots meta inside the page's own `<head>`.
- When the page uses a layout instead: a plain-string `title` or `description` prop on the first
  component, only if it is a local `.astro` file (relative import) that renders
  `<title>{title}</title>` or `content={description}`.
- Alt text and links on `<img>` and `<a>` elements with a literal `src`/`href` in the page.
- `public/robots.txt` and `public/sitemap.xml`, unless an endpoint or `@astrojs/sitemap`
  generates them.
- `redirects` in `astro.config` as `{ status, destination }`. In static output Astro writes a
  meta-refresh page, so the status code applies only with a server adapter.
- Not supported: JSON-LD (needs `set:html`), response headers. Markdown pages are refused.

## Nuxt

`nuxt` in `package.json`. Pages in `pages/*.vue` with `<script setup>`.

- `title`, `description` and `robots` in a top-level `useSeoMeta({ … })`, the description also in
  `useHead({ meta })`, and the canonical as a `{ rel: "canonical", href }` entry in
  `useHead({ link })`. A `useSeoMeta` call (or a `<script setup>` block) is added when missing,
  unless `nuxt.config` turns auto-imports off.
- Alt text and links in the `<template>` (bound `:alt` and components such as `<NuxtImg>` and
  `<NuxtLink>` are refused).
- `public/robots.txt` and `public/sitemap.xml`, unless an SEO module or server route generates them.
- `routeRules[path].redirect` (`{ to, statusCode }`) and `routeRules[path].headers` in
  `nuxt.config`; `/a/*` becomes `/a/**`. These do not apply to `nuxt generate` on a plain static host.
- Refused: Options API pages, computed values, dynamic routes. Not supported: JSON-LD.

## SvelteKit

`@sveltejs/kit` in `package.json`. Pages are `src/routes/**/+page.svelte`.

- `<title>`, description, canonical and robots meta inside `<svelte:head>` (the block is added
  after the last script when missing).
- Alt text and links with literal values in the page's markup.
- `static/robots.txt` and `static/sitemap.xml`, unless a `+server` route generates them.
- Not supported: JSON-LD (needs `{@html}`), redirects and headers (code or host configuration).

## Express (static files)

`express` in `package.json`. SiteSense reads (never runs) up to 200 source files and finds
`express.static(...)` / `serveStatic(...)` folders given as a literal path or
`path.join(__dirname, "...")`, with their mount prefix and `extensions: ["html"]`, and the paths of
`app.get/all/head` route handlers.

- Every HTML change, robots.txt and sitemap.xml on files in those folders.
- Refused: a page that a route handler also answers, pages rendered from templates, static folders
  outside the project (listed as limits).
- Not supported: redirects and headers (code).

## Cloudflare Workers and Pages (static assets)

Detected from `wrangler.json`, `wrangler.jsonc` or `wrangler.toml` (`assets.directory`,
`pages_build_output_dir`, `site.bucket`, `main`, `assets.run_worker_first`), or a `public/`,
`dist/`, `static/` or `out/` folder holding `_headers` or `_redirects`. SiteSense reads the
configuration; it never runs Wrangler or deploys.

- HTML changes on files in the assets folder, robots.txt and sitemap.xml.
- `set-redirect` writes a rule in `_redirects`: a rule with the same source is replaced; otherwise
  the rule goes before the first splat or placeholder rule so it is not shadowed. At most 2,100
  rules and 1,000 characters per line.
- `set-header` writes into `_headers`: replaced in the path's block, added to it, or a new block.
  `/a/*` is native. At most 100 rules. Detach lines (`! Header`) are refused.
- Refused: an assets folder outside the project. Warnings: the folder looks like build output
  (ignored by git or written by the build script), so the next build overwrites changes; a Worker
  that runs first (`run_worker_first`, Pages `_worker.js`) can override files and rules.

## WordPress

Built, **needs a site URL and an Application Password** to connect; verified only against a local
mock of the WordPress REST API (`tests/fixtures/wordpress-mock.ts`), never against a real site.

1. In WordPress, Users → Profile → Application Passwords, create one for a user who can edit pages
   and posts (WordPress 5.6 or later, https required).
2. In SiteSense, Settings → Integrations → WordPress (or the remediation page once it exists),
   enter the site address, the user name and the Application Password. It is stored encrypted and
   never shown again. The connection check only reads.

What it can change:

- SEO title, meta description and canonical through **Yoast SEO** (`_yoast_wpseo_title`,
  `_yoast_wpseo_metadesc`, `_yoast_wpseo_canonical`) or **Rank Math** (`rank_math_title`,
  `rank_math_description`, `rank_math_canonical_url`), and index/noindex with Yoast
  (`_yoast_wpseo_meta-robots-noindex`). **Only when the field appears in the post's REST `meta`**:
  neither plugin registers these fields for the REST API by default, so a site owner has to expose
  them (`register_post_meta(..., ['show_in_rest' => true, 'single' => true, 'type' => 'string'])`).
  Otherwise the change is refused with that reason.
- Alt text and links inside a page's or post's content (edited in place in `content.raw`).

What it refuses: post titles without an SEO plugin (the post title is also the visible heading),
JSON-LD (WordPress strips script tags for most users and SEO plugins own the schema), robots.txt
and sitemaps (generated by WordPress or plugins), redirects and response headers (a redirect plugin
or the web server owns them), and the home page when it lists posts. Unsupported changes are
refused before any request to the site.

The site address is checked against private networks on every request, and redirects are never
followed with the credentials.

## Allowed folders

A local adapter can only use a folder **inside** one of the allowed parent folders:
`SITESENSE_ADAPTER_ROOTS` (separated by `;` on Windows and `:` elsewhere), or by default
`<SITESENSE_DATA_DIR>/sites`. Inside that folder, SiteSense refuses absolute paths, `..`, and
symbolic links or junctions anywhere on a path, and writes each file atomically (temporary file,
then rename).

## Which findings map to which change

| Audit check | Change |
|---|---|
| meta.title-missing, -long, -duplicate, -multiple | set-title |
| meta.description-missing, -long, -duplicate | set-meta-description |
| canonical.relative, -non-200, -conflicting, -invalid | set-canonical (filled in from the evidence where it can be) |
| indexability.homepage-noindex, sitemap.noindex | set-robots-meta `index, follow` |
| sitemap.redirect, -canonicalized, -robots-blocked, -error, -noindex | set-sitemap (indexable pages of the latest crawl) |
| a11y.img-alt-missing | set-image-alt (one per image) |
| links.broken-internal | replace-link |
| robots.homepage-blocked, robots.syntax | set-robots-txt |

Values that need judgement (titles, descriptions, alt text, link targets) are left for a person.

## Writing an adapter

Implement `SiteAdapter` from `@sitesense/adapters` (`detect`, `readPage`, `plan`, `read`, `write`)
and register a factory with `registerAdapter`. `plan` must return exact before/after content for
every target, and refuse with a reason anything it cannot change safely. Declare a
`capabilities` matrix on the factory and start `plan` with `splitByCapability(matrix, ops)` so the
matrix and the planner cannot disagree; `supportsOf(matrix)` gives the `supports` list.
Edit source files through `ConfinedFs` only; never import, require or run project code.

Each built-in adapter is tested end to end (propose, approve, apply, verify, roll back) on a small
fixture project in `tests/fixtures/projects/` (`tests/framework-remediation.test.ts`), and its
edits and refusals in `tests/framework-adapters.test.ts`.
