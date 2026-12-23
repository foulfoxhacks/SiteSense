# Current task

**Phase E1, cycle 30: MCP from separate processes and email against a local SMTP sink**

Cycles 27 (PostgreSQL), 28 (worker processes) and 29 (Docker rendering image in CI, systemd units checked) are done. Cycle 30 drives the MCP server from a separate client process over HTTP (a running web server) and stdio with the official MCP client, in CI as well, and re-checks email delivery against a local SMTP sink only. Real email needs the user's provider (INTEGRATION_STATUS.md).
