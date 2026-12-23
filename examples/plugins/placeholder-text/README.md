# placeholder-text (example SiteSense plugin)

Adds one audit check, `plugin.placeholder-text.title`, which flags pages whose `<title>` or `<h1>` still contains placeholder text such as "Lorem ipsum", "TODO" or "Untitled".

To try it, copy this folder into your plugin folder and point SiteSense at it:

```sh
SITESENSE_PLUGIN_DIR=/srv/sitesense-plugins
```

Restart SiteSense. The check runs on the next crawl. See docs/plugins.md, and read a plugin before you install it: plugins run with SiteSense's full privileges.
