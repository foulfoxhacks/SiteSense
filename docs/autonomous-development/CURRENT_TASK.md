# Current task

**Phase E2, cycle 32: plugin health and decisions in the app and API, plugin signing CLI, worker end to end**

Cycle 31 made untrusted plugins run isolated (own process, permission model, capabilities, signatures, limits, auto-disable) and verified it with adversarial tests (SECURITY_REVIEW S-32). Next: persist each process's plugin decisions and health so the app and `/api/v1` can show them (known issue 38), add `sitesense plugins keygen|sign|verify|hash`, and run an isolated plugin through a real crawl in a worker process.
