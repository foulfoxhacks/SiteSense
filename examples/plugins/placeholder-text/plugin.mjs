// Example SiteSense plugin: flags pages whose title or main heading is still placeholder text.
// Plain JavaScript with no imports, so it can be copied into SITESENSE_PLUGIN_DIR as is.
// It declares crawl.read and findings.emit in sitesense-plugin.json and runs isolated (docs/plugins.md).

const PLACEHOLDER = /\b(lorem ipsum|todo|tbd|untitled( document)?|page title|coming soon)\b/i;

export default {
  name: "placeholder-text",
  version: "1.0.0",
  apiVersion: 1,
  setup(api) {
    api.registerCheck({
      id: "title",
      category: "content",
      title: "Placeholder text in the title or main heading",
      run(crawl) {
        const findings = [];
        for (const page of crawl.pages) {
          const x = page.extract;
          if (!x || page.status !== 200) continue;
          const hits = [x.title, ...(x.h1 ?? [])].filter((t) => typeof t === "string" && PLACEHOLDER.test(t));
          if (hits.length) findings.push({
            severity: "medium",
            title: "Placeholder text in the title or main heading",
            affectedUrls: [page.url],
            evidence: { text: hits.slice(0, 3) },
            remediation: "Replace the placeholder with the page's real title and heading.",
          });
        }
        return findings;
      },
    });
  },
};
