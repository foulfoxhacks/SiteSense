# Current task

**Phase E1, cycle 28: multiple worker processes under contention**

Cycle 27 (PostgreSQL verification: upgrades from every schema version, concurrent migrations, backup/restore integrity) is done. Cycle 28 runs several real worker processes against one PostgreSQL database and checks that leases, fencing, idempotency keys and concurrency keys keep every job's side effect to exactly one, including when a worker is killed mid-job. Then: Docker rendering image in CI, systemd verification, MCP from separate processes, email against a local sink.
