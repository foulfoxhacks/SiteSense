# Current task

**Phase E1, cycle 29: Docker rendering image in CI and systemd unit verification**

Cycles 27 (PostgreSQL verification) and 28 (worker processes under contention, SIGKILL takeover, stalled workers fenced) are done. Cycle 29 builds the Docker image with `SITESENSE_RENDERING=1` in CI and renders a JavaScript page in it, and verifies the systemd units with `systemd-analyze verify` (WSL locally, CI). Then: MCP from separate processes, email against a local SMTP sink.
