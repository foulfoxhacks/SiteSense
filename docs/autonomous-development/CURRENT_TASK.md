# Current task

**Phase E3, cycle 34: remediation reliability (site-level check after apply), handlers' bookkeeping on ctx.fenced (known issue 34), persistent previews**

Phase E2 is done: cycles 31 to 33 isolated untrusted plugins (adversarial escape tests on Windows and Linux), persisted their decisions and health (app panel, `GET /api/v1/plugins`), added the signing CLI, moved the Docker image to Node.js 26 and added re-enable across processes. Next (E3): after a remediation is applied, crawl the site and compare with the previous crawl so fixes cannot break unrelated pages; move remaining job bookkeeping onto `ctx.fenced`; previews that survive worker restarts.
