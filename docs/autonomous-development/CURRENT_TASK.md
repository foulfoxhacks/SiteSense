# Current task

**Phase E2, cycle 31: plugin isolation (plugins out of the server process, capability API)**

Phase E1 (cycles 27 to 30) is done: PostgreSQL upgrades, backups and concurrent migrations; worker processes under contention, SIGKILL and stalls; the rendering Docker image and systemd checks in CI; MCP and email across processes. Open E1 items need the user (systemd on a host with sudo, a real SMTP provider, a third-party MCP client). Next: run plugins outside the server process with only the capabilities they declare (SECURITY_REVIEW, plugin SDK).
