# systemd install

Status: checked with `systemd-analyze verify` and `systemd-analyze security` (exposure 3.1, limit 4.5) on systemd 255, locally and in CI (`verify.sh`); not yet installed and started on a host. Treat them as a starting point and report problems.

Requires Node.js 22 or later as `node` in `/usr/local/bin` or `/usr/bin` (systemd looks the bare name up there).

```sh
sudo useradd --system --home /var/lib/sitesense --shell /usr/sbin/nologin sitesense
sudo mkdir -p /var/lib/sitesense /etc/sitesense
sudo chown sitesense:sitesense /var/lib/sitesense
sudo git clone <repo> /opt/sitesense && cd /opt/sitesense
sudo corepack enable && sudo pnpm install --frozen-lockfile && sudo pnpm --filter @sitesense/web build
sudo chown -R sitesense:sitesense /opt/sitesense/apps/web/.next

sudo tee /etc/sitesense/sitesense.env >/dev/null <<'ENV'
SITESENSE_DATA_DIR=/var/lib/sitesense
SITESENSE_SECRET_KEY=<generate: openssl rand -base64 32>
SITESENSE_PUBLIC_URL=https://sitesense.example.com
PORT=3000
# Choose one database. PostgreSQL (recommended; needed for separate workers). Paste the URL as given,
# with no quotes needed even when it contains & (Neon: ?sslmode=require&channel_binding=require):
# DATABASE_URL=postgres://sitesense:<password>@127.0.0.1:5432/sitesense
# Or the embedded database in SITESENSE_DATA_DIR. Without one of the two, SiteSense refuses to start
# (it does not fall back to an empty embedded database when DATABASE_URL is missing):
SITESENSE_EMBEDDED_DB=1
ENV
# systemd reads the file as root; the sitesense user only needs to read it for CLI commands.
sudo chown root:sitesense /etc/sitesense/sitesense.env && sudo chmod 640 /etc/sitesense/sitesense.env

sudo -u sitesense --preserve-env=PATH node --import tsx packages/cli/src/bin.ts --env-file /etc/sitesense/sitesense.env init
sudo cp infrastructure/systemd/sitesense.service infrastructure/systemd/sitesense-worker@.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now sitesense
# Optional extra workers (PostgreSQL only); instances 1 to 9 get liveness ports 9461 to 9469:
sudo systemctl enable --now sitesense-worker@1
```

Run other CLI commands the same way: `sudo -u sitesense node --import tsx packages/cli/src/bin.ts --env-file /etc/sitesense/sitesense.env doctor`. Do not load the file with `set -a; . sitesense.env`: the shell treats `&` in an unquoted URL (Neon's `?sslmode=require&channel_binding=require`) as "run in background" and silently drops the rest of the line. `--env-file` (or `SITESENSE_ENV_FILE`) parses the file like systemd and dotenv do.

After editing a unit, run `infrastructure/systemd/verify.sh` (read-only; add `--node /usr/bin/true` on a machine without Node.js).

Put a TLS-terminating reverse proxy (Caddy or nginx) in front of port 3000. The app sets `Secure` cookies when `NODE_ENV=production`.
