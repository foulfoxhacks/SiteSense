import Link from "next/link";
import { CAPABILITIES } from "@/lib/capabilities";

export const metadata = { title: "SiteSense: self-hosted crawling, audits and bounded automation" };

/** Output of `sitesense crawl` / `sitesense audit --verbose` against tests/fixtures, shortened (IDs and URLs elided). */
const TRANSCRIPT = `$ sitesense crawl http://127.0.0.1:59991/ --delay-ms 50
Action 37d3c209-…: queued
Result: succeeded (12 pages stored; crawl succeeded)
Crawl 43e6bb82-…: 12 pages. Findings: critical 1, high 5, medium 6, low 13
Duplicate clusters: 1

$ sitesense audit --verbose
[CRITICAL] new  p 60  Redirect loop  (redirect.loop, 1 URL)
    http://127.0.0.1:59991/loop1
    evidence: {"chain":[{"url":".../loop1","status":301,"location":".../loop2"},
               {"url":".../loop2","status":301,"location":".../loop1"}]}
    fix: Fix the redirect rules so the chain ends at a 200 page.
[HIGH    ] new  p 55  Broken internal link (HTTP 404)  (links.broken-internal)
[HIGH    ] new  p 55  Sitemap URL blocked by robots.txt  (sitemap.robots-blocked)`;

export default function Home() {
  const working = CAPABILITIES.filter((c) => c.state !== "not-built");
  const notBuilt = CAPABILITIES.filter((c) => c.state === "not-built");
  return (
    <div className="min-h-dvh">
      <header className="mx-auto flex max-w-[1120px] items-center justify-between px-5 py-4">
        <span className="flex items-center gap-2 font-semibold">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><path d="M9 1.5 16 5.5v7L9 16.5 2 12.5v-7z" fill="none" stroke="var(--accent)" strokeWidth="1.6" /><circle cx="9" cy="9" r="2.2" fill="var(--accent)" /></svg>
          SiteSense
        </span>
        <nav aria-label="Site" className="flex gap-4 text-[13px] text-muted">
          <a href="#install" className="hover:text-fg">Install</a>
          <a href="#capabilities" className="hover:text-fg">Capabilities</a>
          <a href="/api/v1/openapi.json" className="hover:text-fg">API</a>
          <Link href="/login" className="text-fg hover:text-accent">Sign in</Link>
        </nav>
      </header>

      <main>
        <section className="mx-auto grid max-w-[1120px] gap-10 px-5 pb-16 pt-10 lg:grid-cols-[1fr_1.15fr] lg:items-center">
          <div>
            <h1 className="max-w-[18ch] text-[34px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[42px]">Every finding comes with the evidence behind it.</h1>
            <p className="mt-4 max-w-[52ch] text-[15px] leading-relaxed text-muted">
              SiteSense is a self-hosted crawler and technical auditor by FoulFoxHacks. It respects robots.txt, stores what it fetched, and runs automation only inside rules and budgets you set. Each action is checked against policy, queued, executed and verified.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <a href="#install" className="inline-flex h-9 items-center rounded bg-accent px-4 text-[14px] font-medium text-accent-ink hover:brightness-110">Install it</a>
              <Link href="/login" className="inline-flex h-9 items-center rounded border border-line-strong px-4 text-[14px] hover:border-muted">Open the app</Link>
            </div>
          </div>
          <figure className="min-w-0">
            <pre className="overflow-x-auto rounded-md border border-line bg-surface p-4 font-mono text-[12px] leading-[1.55] text-fg"><code>{TRANSCRIPT}</code></pre>
            <figcaption className="mt-2 text-[12px] text-muted">Real output, shortened, from crawling the deliberately broken test site in <code className="font-mono">tests/fixtures</code>.</figcaption>
          </figure>
        </section>

        <section id="install" className="border-y border-line bg-surface">
          <div className="mx-auto max-w-[1120px] px-5 py-12">
            <h2 className="text-[20px] font-semibold tracking-[-0.01em]">Install</h2>
            <p className="mt-1 max-w-[64ch] text-[14px] text-muted">Needs Node.js 22 or newer and pnpm. The embedded database needs no other services; use PostgreSQL when you want a separate worker.</p>
            <ol className="mt-6 grid gap-6 md:grid-cols-3">
              {[
                { t: "Get the code and dependencies", c: "git clone <your fork of sitesense>\ncd sitesense\npnpm install" },
                { t: "Create the admin and connect a site", c: "pnpm sitesense init\npnpm sitesense doctor" },
                { t: "Start the app under supervision", c: "pnpm sitesense start\n# http://localhost:3000" },
              ].map((s, i) => (
                <li key={s.t}>
                  <p className="mb-2 text-[13px] font-medium"><span className="mr-2 text-accent">{i + 1}.</span>{s.t}</p>
                  <pre className="overflow-x-auto rounded border border-line bg-canvas p-3 font-mono text-[12px]"><code>{s.c}</code></pre>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="capabilities" className="mx-auto max-w-[1120px] px-5 py-12">
          <h2 className="text-[20px] font-semibold tracking-[-0.01em]">What works today</h2>
          <dl className="mt-5 grid gap-x-10 gap-y-5 md:grid-cols-2">
            {working.map((c) => (
              <div key={c.name}>
                <dt className="font-medium">{c.name}{c.state === "partial" && <span className="ml-2 text-[12px] font-normal text-medium">partial</span>}</dt>
                <dd className="mt-0.5 max-w-[60ch] text-[13.5px] text-muted">{c.note}</dd>
              </div>
            ))}
          </dl>
          <h2 className="mt-12 text-[20px] font-semibold tracking-[-0.01em]">Not built yet</h2>
          <p className="mt-1 max-w-[64ch] text-[14px] text-muted">These are on the roadmap. They have no screens in the app, and SiteSense shows no data it doesn't collect.</p>
          <ul className="mt-4 grid gap-x-10 gap-y-2 text-[13.5px] md:grid-cols-2">
            {notBuilt.map((c) => <li key={c.name}><span className="text-fg">{c.name}.</span> <span className="text-muted">{c.note}</span></li>)}
          </ul>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-[1120px] flex-wrap justify-between gap-2 px-5 py-6 text-[12px] text-muted">
          <span>SiteSense by FoulFoxHacks. Open source under AGPL-3.0.</span>
          <span>Observe. Discover. Adapt. Repair. Grow.</span>
        </div>
      </footer>
    </div>
  );
}
