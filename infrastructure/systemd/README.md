# systemd install

Status: these units have not been run on a systemd host yet. Treat them as a starting point and report problems.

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
PORT=3000
# For PostgreSQL (recommended for more than one worker):
# DATABASE_URL=postgres://sitesense:<password>@127.0.0.1:5432/sitesense
ENV
sudo chmod 600 /etc/sitesense/sitesense.env

sudo -u sitesense --preserve-env=PATH sh -c 'set -a; . /etc/sitesense/sitesense.env; node --import tsx packages/cli/src/bin.ts init'
sudo cp infrastructure/systemd/sitesense.service infrastructure/systemd/sitesense-worker@.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now sitesense
# Optional extra workers (PostgreSQL only):
sudo systemctl enable --now sitesense-worker@1
```

Put a TLS-terminating reverse proxy (Caddy or nginx) in front of port 3000. The app sets `Secure` cookies when `NODE_ENV=production`.
