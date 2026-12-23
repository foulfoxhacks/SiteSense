# Current task

**Phase E2, cycle 33: Docker image on Node.js 26 (native network denial for isolated plugins), re-enable a disabled plugin from the app**

Cycle 31 isolated untrusted plugins; cycle 32 persisted each process's plugin decisions and health (`plugin_status`, Health & recovery > Plugins, `GET /api/v1/plugins`), added `sitesense plugins keygen|sign|verify|hash|list`, and ran an isolated plugin through a real crawl in a worker process on PostgreSQL. Next: move the Docker image to Node.js 26 so isolated plugins get native network denial there without `allowWeakNetworkIsolation` (known issue 36; verified in the CI image job), and let an administrator re-enable a disabled plugin across processes (known issue 38). Then E3.
