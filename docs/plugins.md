# Plugins

Plugins add audit checks to SiteSense, and (trusted plugins only) integration providers and framework adapters.

Since cycle 31 every plugin is **untrusted by default** and runs **isolated**: in its own Node.js process, with only the capabilities its manifest declares and the administrator approves. A plugin runs inside SiteSense with full privileges only when an administrator marks it **trusted** in the plugin policy.

> **Public plugin distribution.** Isolation is a prerequisite for accepting third-party plugins. Read "What isolation covers" below before relying on it: it is Node.js's permission model plus SiteSense's own guard, not an operating-system sandbox.

## Installing

1. Make a folder for plugins, for example `/srv/sitesense-plugins`, with one subfolder per plugin. The subfolder name must equal the plugin's name.
2. Set `SITESENSE_PLUGIN_DIR=/srv/sitesense-plugins`.
3. Write a plugin policy (below), for example `/etc/sitesense/plugins-policy.json`, and set `SITESENSE_PLUGIN_POLICY` to its path. Keep it where plugins cannot write (not inside the plugin folder).
4. Restart SiteSense.

Plugins are loaded once at start by the web app, the worker and `sitesense mcp`. The decision for each plugin (trusted, isolated or refused, and why) is written to the server log and returned by `listLoadedPlugins()`. A refused plugin never stops the others or SiteSense.

An example is in [`examples/plugins/placeholder-text`](../examples/plugins/placeholder-text). It flags pages whose title or main heading is still placeholder text, and runs isolated.

## The plugin policy

Without `SITESENSE_PLUGIN_POLICY` the defaults apply: unsigned plugins are refused, nothing is trusted, and plugins get `crawl.read` and `findings.emit` when they declare them.

```json
{
  "allowUnsigned": false,
  "trustedKeys": ["<ed25519 public key, raw base64 or PEM>"],
  "defaultCapabilities": ["crawl.read", "findings.emit"],
  "allowWeakNetworkIsolation": false,
  "maxConsecutiveFailures": 3,
  "plugins": {
    "placeholder-text": { "sha256": "<tree hash>" },
    "my-fetcher": {
      "capabilities": ["crawl.read", "findings.emit", "net.fetch"],
      "network": ["https://api.example.com"],
      "timeoutMs": 10000,
      "memoryMb": 128
    },
    "my-cms-adapter": { "trusted": true, "sha256": "<tree hash>" },
    "old-plugin": { "enabled": false }
  }
}
```

| Setting | Meaning |
|---|---|
| `allowUnsigned` | Run unsigned (or signed by an unknown key) plugins, still isolated. Default false. A plugin whose files do not match its signature is refused even then. |
| `trustedKeys` | Publisher keys whose signatures count. |
| `defaultCapabilities` | Capabilities granted to plugins without their own `capabilities` entry, when they declare them. |
| `allowWeakNetworkIsolation` | See "Node.js versions" below. Default false. |
| `maxConsecutiveFailures` | Crashes, timeouts, limit kills or protocol violations in a row before a plugin is disabled (1 to 100, default 3). |
| `plugins.<name>.sha256` | Approves exactly these files (the tree hash, see "Signing"). A plugin whose files differ is refused. A pinned unsigned plugin loads without `allowUnsigned`. |
| `plugins.<name>.capabilities` | Capabilities approved for this plugin (replaces `defaultCapabilities`). |
| `plugins.<name>.network` | Origins `net.fetch` may reach (only those also declared in the manifest). |
| `plugins.<name>.privateNetwork` | Let `net.fetch` reach private and loopback addresses (local development). |
| `plugins.<name>.timeoutMs`, `memoryMb` | Time limit per audit (100 to 300000, default 10000) and V8 heap (16 to 4096 MB, default 128). |
| `plugins.<name>.trusted` | Run in-process with full privileges. Needs a matching `sha256` or a signature by a trusted key. |
| `plugins.<name>.enabled` | `false` refuses the plugin. |

An invalid policy file loads no plugins at all (logged), rather than falling back to something more permissive.

## Writing a plugin

A plugin is a folder with a manifest, `sitesense-plugin.json`:

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "apiVersion": 1,
  "entry": "plugin.mjs",
  "capabilities": ["crawl.read", "findings.emit"],
  "network": []
}
```

and the entry module, whose default export is the plugin:

```js
export default {
  name: "my-plugin",      // the same as the manifest and the folder
  version: "1.0.0",
  setup(api) {
    api.registerCheck({ id: "my-check", category: "content", title: "…", async run(crawl) { return [/* findings */]; } });
    api.log("message");
  },
};
```

With TypeScript, `definePlugin` from `@sitesense/plugins` gives the types. Plugins written for the cycle 26 SDK work isolated without changes as long as they only register checks and import nothing outside their folder except the allowed built-in modules (`assert`, `buffer`, `crypto`, `events`, `fs` and `fs/promises` (read-only, own folder), `path`, `querystring`, `stream`, `string_decoder`, `timers`, `url`, `util`, `zlib`). In an isolated plugin `run` may be async.

### Capabilities

| Capability | What it allows |
|---|---|
| `crawl.read` | Receive the crawl being audited: page URLs, statuses, response headers (without `Set-Cookie`), extracted titles, headings, text blocks and links. |
| `findings.emit` | Return findings. A check needs both `crawl.read` and `findings.emit`. |
| `net.fetch` | `api.fetch(url)`: SiteSense makes a GET request for the plugin, only to origins both declared in the manifest and approved in the policy, never following redirects, with SiteSense's private-address checks (unless `privateNetwork`), 10 s timeout, 1 MB response limit, 20 requests per audit and 60 per minute. The plugin gets status, content type and body. |

A capability the manifest declares but the policy does not approve is denied, and recorded as denied.

### Audit checks

`run(crawl)` returns findings: `severity` (critical, high, medium, low, info), `title`, `affectedUrls`, and optionally `evidence`, `remediation` and `fingerprint`. SiteSense sets the check id to `plugin.<plugin name>.<id>` and adds the category you registered, so plugin findings cannot pass as built-in ones. A check that throws or returns something malformed is skipped for that crawl and its error is recorded; the built-in audit still runs. Isolated checks run in crawl analysis, Digital Twin previews and remediation verification (the asynchronous audit, `runAuditAsync`); the synchronous `runAudit` runs trusted checks only.

### Providers and adapters (trusted plugins only)

`api.registerProvider` and `api.registerAdapter` use the same contracts as the built-in ones (`IntegrationProvider` in `@sitesense/integrations`, `AdapterFactory` in `@sitesense/adapters`). They handle credentials and write to websites, so an isolated plugin that calls them fails setup with "only available to trusted plugins". Built-in ids cannot be replaced. Adapter writes go through remediation, with its approvals, snapshots, verification and rollback. If `setup` fails part-way, everything the plugin registered is removed again.

## Signing

The integrity of a plugin is the SHA-256 of every file in its folder (links and special files are refused). A publisher signs the list of file hashes with an ed25519 key; the signature is in `sitesense-plugin.sig.json` inside the folder. Verification recomputes every hash and requires exactly the signed set of files: a changed, added or removed file fails, and the plugin is refused even if unsigned plugins are allowed. The files are checked again before every start of the plugin's process, so files changed after loading disable the plugin (recorded as an integrity failure) instead of running the new code.

The functions are in `@sitesense/plugins`: `generateSigningKey()`, `signPlugin(dir, { name, version }, privateKeyPem)`, `verifyPlugin(dir, trustedKeys)`, `hashPluginFiles(dir)` and `treeHash(files)` (the value for `sha256` in the policy).

From the command line:

```sh
sitesense plugins keygen --out publisher.pem   # private key file (mode 600, never printed); prints the public key for trustedKeys
sitesense plugins sign ./my-plugin --key publisher.pem   # writes sitesense-plugin.sig.json (name and version from the manifest)
sitesense plugins verify ./my-plugin   # against SITESENSE_PLUGIN_POLICY's trustedKeys; exit code 1 unless signed
sitesense plugins hash ./my-plugin     # the tree hash to pin as sha256
sitesense plugins list [--json]        # loads SITESENSE_PLUGIN_DIR under the policy and prints each decision
```

`keygen` refuses to overwrite an existing file. Keep the private key off the server that runs the plugins.

## Health

Each isolated plugin counts runs, failures, crashes, timeouts, memory and output kills, protocol violations, fetches and refused fetches, restarts, and the last error with its kind. After `maxConsecutiveFailures` failures in a row (a success resets the count) the plugin is disabled in that process: its checks are skipped with "plugin disabled" until it is re-enabled (`enablePlugin(name)`) or SiteSense restarts. An integrity failure disables it at once.

Every process that loads plugins (the web app, each worker) writes its decisions and its isolated plugins' health to the `plugin_status` table when it starts, and again at most once a second after a health change; a worker removes its rows when it stops gracefully, and rows older than a week are pruned. Administrators see them under **Health & recovery > Plugins** (viewers do not), and API keys with `integration.manage` get them from `GET /api/v1/plugins` (without server file paths). An administrator re-enables a disabled plugin with **Re-enable in all processes** on that page (`integration.manage`, audited as `plugin.reenable`): the web process applies it at once, and every other process polls `plugin_enable_requests` every 10 seconds and re-enables the plugin if it had disabled it. A request applies once: if the plugin fails again it stays disabled until the next request. Re-enabling does not skip the integrity check.

## What isolation covers

An isolated plugin runs in a separate `node` process started with:

- `--permission` (Node.js's permission model) with `--allow-fs-read=<the plugin's folder>` and nothing else granted: no file writes anywhere, no reads outside its folder, no child processes, worker threads, native addons (`--no-addons` as well), WASI or inspector; on Node.js 25 and later also no network (TCP, UDP, DNS, local pipes and sockets).
- An empty environment: no `SITESENSE_SECRET_KEY`, `DATABASE_URL` or anything else (on Windows libuv adds eleven standard variables such as `USERNAME` and `TEMP`; SiteSense's runner deletes them before the plugin loads).
- `--max-old-space-size` (default 128 MB) and `--disable-proto=delete`.

Before the plugin is imported, SiteSense's runner in that process:

- refuses every built-in module not on the list above (network, processes, workers, `vm`, `module`, `inspector`, `wasi`, `diagnostics_channel`…) and any module outside the plugin folder, through module hooks;
- removes `fetch`, `WebSocket`, `EventSource`, `process.getBuiltinModule`, `process.binding`, `process.dlopen`, the active-handle accessors, `process.kill` (Node.js's permission model does not restrict signals), `process.execve` and the uid/gid setters, and replaces `process.stdin`/`stdout`/`stderr`, so the plugin cannot reach the protocol pipe's handle;
- routes console output into at most 200 log messages per audit.

The host process:

- validates every message (fixed shapes, sizes, no `__proto__`/`constructor`/`prototype` keys anywhere) and kills the plugin on anything else (protocol violation);
- validates every finding (severity, sizes, at most 500 per check);
- kills the process after the time limit, after a message over 4 MB, more than 16 MB of output or 2,000 messages in one audit, or more than 4 MB on stderr; on Linux also when resident memory exceeds twice the heap limit plus 64 MB;
- performs `net.fetch` itself, under the policy's allow-list.

All of this is tested by adversarial fixture plugins in [`tests/plugin-isolation.test.ts`](../tests/plugin-isolation.test.ts) (read outside the folder, read the parent's environment, environment secrets, writes, processes, signals, network to a local listener, endless loops, heap and off-heap memory bombs, huge output, stderr floods, forged and malformed messages, prototype pollution, tampered files before and after loading), on Windows locally and on Linux in CI, on Node.js 24 and 26 (and 22 in the main CI job).

### What isolation does not cover

- **It is not an operating-system sandbox.** The plugin process runs as the same operating-system user as SiteSense. The permission model is enforced inside Node.js; a bug in Node.js or V8 that lets code escape it would give the plugin that user's rights. For untrusted code from unknown authors, also run SiteSense itself with least privilege (the systemd units and the Docker image do).
- **Node.js before 25 does not deny network access.** There, network blocking rests on SiteSense's runner (module hooks and removed globals) inside the plugin's own process, which is a weaker, JavaScript-level guard. Isolated plugins are therefore refused on those versions unless the policy sets `allowWeakNetworkIsolation`. The Docker image uses Node.js 26 since cycle 33, so this does not apply there (checked in CI by `scripts/plugin-smoke.ts` inside the image). Signals and `execve` are likewise blocked only by the runner on every version.
- **Memory outside the V8 heap** (Buffers, ArrayBuffers) is capped only on Linux (resident-memory watchdog, checked every 50 ms). On Windows and macOS a plugin can allocate it until the time limit.
- **CPU and timing side channels**, and CPU use until the time limit, are not prevented. Each audit can use one core for up to `timeoutMs`.
- **Reading its own folder** is allowed, including anything an administrator puts there.
- **What a plugin returns is trusted as content**: its findings appear in the app and API (rendered as text), and `net.fetch` responses reach the plugin. A plugin can still report misleading findings under its own check ids.
- **Time of check to time of use**: files are verified at load and before each process start, not while the process reads them. Someone who can write to the plugin folder can already change what runs.
- Trusted plugins have none of these protections.

## Node.js versions

| Node.js | Isolated plugins |
|---|---|
| 22.15 to 24 | Permission model for files, processes, workers, addons, WASI and inspector. Network blocked only by SiteSense's runner, so refused unless `allowWeakNetworkIsolation` is set. |
| 25 and later | As above, and network denied by Node.js itself. |
| older than 22.15 | No `module.registerHooks`: isolated plugins are refused. Trusted plugins still work. |

SiteSense detects this at start by running a probe process, not from the version number. To check an installation: `node --import tsx scripts/plugin-smoke.ts` (add `--allow-weak` on Node.js 22 or 24) tests the bare permission model against a local listener and runs the example plugin isolated on a real crawl.
