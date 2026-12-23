# placeholder-text (example SiteSense plugin)

Adds one audit check, `plugin.placeholder-text.title`, which flags pages whose `<title>` or `<h1>` still contains placeholder text such as "Lorem ipsum", "TODO" or "Untitled".

To try it, copy this folder into your plugin folder and point SiteSense at it:

```sh
SITESENSE_PLUGIN_DIR=/srv/sitesense-plugins
```

The manifest `sitesense-plugin.json` declares the two capabilities the check needs (`crawl.read`, `findings.emit`), so it runs isolated in its own Node.js process. It is not signed: allow it with a plugin policy (`SITESENSE_PLUGIN_POLICY`) that pins its hash or sets `allowUnsigned`. Restart SiteSense. The check runs on the next crawl. See docs/plugins.md.
