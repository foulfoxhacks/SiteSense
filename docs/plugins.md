# Plugins

Plugins add audit checks, integration providers and framework adapters to SiteSense.

> **Trust warning.** A plugin runs inside the SiteSense server and worker with all of their privileges: the database, stored credentials, files and the network. **There is no sandbox.** Install only plugins you have read, or whose author you trust, the same as any other server software.

## Installing

1. Make a folder for plugins, for example `/srv/sitesense-plugins`, with one subfolder per plugin.
2. Set `SITESENSE_PLUGIN_DIR=/srv/sitesense-plugins` and restart SiteSense.

Plugins are loaded once at start by the web app, the worker and `sitesense mcp`. Each plugin that fails to load is reported in the server log with the reason. The others still load, and so does SiteSense.

An example is in [`examples/plugins/placeholder-text`](../examples/plugins/placeholder-text). It flags pages whose title or main heading is still placeholder text.

## Writing a plugin

A plugin is a folder with `plugin.mjs` (or `plugin.js`, `index.mjs`, `index.js`, or a `package.json` `main` inside the folder). Its default export:

```js
export default {
  name: "my-plugin",      // lowercase letters, digits, dashes
  version: "1.0.0",
  apiVersion: 1,          // plugin API version it needs
  setup(api) {
    api.registerCheck({ id: "my-check", category: "content", title: "…", run(crawl) { return [/* findings */]; } });
    api.registerProvider(provider); // same contract as built-in integration providers
    api.registerAdapter(factory);   // same contract as built-in framework adapters
    api.log("message");
  },
};
```

With TypeScript, `definePlugin` from `@sitesense/plugins` gives the types.

### Audit checks

`run(crawl)` receives the crawl result (pages with status, headers and extracted title, headings, links and so on). It returns findings: `severity` (critical, high, medium, low, info), `title`, `affectedUrls`, and optionally `evidence`, `remediation` and `fingerprint`. SiteSense sets the check id to `plugin.<plugin name>.<id>` and adds the category you registered, so plugin findings cannot pass as built-in ones. A check that throws or returns something malformed is skipped for that crawl. The built-in audit still runs.

### Providers and adapters

Use the same contracts as the built-in ones (`IntegrationProvider` in `@sitesense/integrations`, `AdapterFactory` in `@sitesense/adapters`). Built-in ids cannot be replaced. Adapter writes go through remediation, with its approvals, snapshots, verification and rollback.

If `setup` fails part-way, everything the plugin registered is removed again.
