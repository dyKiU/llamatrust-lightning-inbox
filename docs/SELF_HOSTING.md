# Self-Hosting Lightning Inbox

This guide explains how to deploy your own fork of Lightning Inbox on a VPS with a public inbox domain.

## Overview

A working deployment has two pieces:

1. The app in this repo
   - HTTP API
   - inbox lifecycle
   - retrieval endpoints
   - Lightning payment integration
   - internal webhook endpoints for SMTP handoff

2. An SMTP receiver
   - accepts mail for `YOUR_INBOX_DOMAIN`
   - forwards normalized messages into the app
   - this workspace includes a Haraka scaffold in `../haraka`

Suggested host layout:
- app URL: `https://YOUR_APP_DOMAIN`
- inbox domain: `YOUR_INBOX_DOMAIN`
- MX host: `mail.YOUR_INBOX_DOMAIN`

Example:
- app URL: `https://inbox.example.net`
- inbox domain: `inbox.example.net`
- MX host: `mail.inbox.example.net`

## Requirements

Minimum VPS shape:
- Ubuntu or similar Linux distribution
- public IPv4
- inbound ports `80`, `443`, and `25`
- Node.js 22
- nginx
- systemd
- certbot

## 1. DNS setup

Create these records:

```dns
YOUR_APP_DOMAIN        A    YOUR_VPS_IP
mail.YOUR_INBOX_DOMAIN A    YOUR_VPS_IP
YOUR_INBOX_DOMAIN      MX   10 mail.YOUR_INBOX_DOMAIN
```

Useful checks:

```bash
dig +short YOUR_APP_DOMAIN A
dig +short YOUR_INBOX_DOMAIN MX
dig +short mail.YOUR_INBOX_DOMAIN A
```

## 2. Clone and install the app

```bash
git clone YOUR_FORK_URL /srv/lightning-inbox
cd /srv/lightning-inbox
npm ci
npm test
```

## 3. Create the app environment file

Copy the example and fill real values:

```bash
cp .env.example .env
```

Minimum production values:

```env
NODE_ENV=production
PORT=3456

INBOX_DOMAIN=YOUR_INBOX_DOMAIN
INBOX_TTL_HOURS=24
INBOX_GRACE_PERIOD_HOURS=24
INBOX_CLAIM_TTL_SECONDS=120

CLIENT_TOKEN_PRICE_SATS=100
CLIENT_TOKEN_TTL_DAYS=30

INBOX_API_KEY=replace-with-api-key-if-you-use-global-auth
INTERNAL_INGEST_SECRET=replace-with-long-random-secret
LIGHTNING_WEBHOOK_SECRET=replace-with-long-random-secret
EMAIL_WEBHOOK_SECRET=replace-with-long-random-secret

LNBITS_URL=https://YOUR_LNBITS_HOST
LNBITS_INVOICE_KEY=YOUR_LNBITS_INVOICE_KEY
WEBHOOK_URL=https://YOUR_APP_DOMAIN/webhook/lightning
```

Notes:
- if `LNBITS_URL` is unset, the app stays in mock Lightning mode
- `INTERNAL_INGEST_SECRET` must match the SMTP receiver config
- keep `.env` only on the server, never in git

## 4. Install the systemd service

Create a dedicated `lightning-inbox` service account and grant it access only to the required application/database files and environment. Do not run this service as root.

Keep the code root-owned and read-only; put the SQLite database in a data directory the
service account owns (for example `/var/lib/lightning-inbox`) and symlink it as
`inboxes.db` in the app directory. SQLite follows the symlink, so its journal is created
in the data directory. Make `.env` readable only by root and the service group (`0640`).

Example unit:

```ini
[Unit]
Description=Lightning Inbox Service
After=network.target

[Service]
Type=simple
User=lightning-inbox
Group=lightning-inbox
WorkingDirectory=/srv/lightning-inbox
EnvironmentFile=/srv/lightning-inbox/.env
# Use the same Node binary that node_modules was installed with.
ExecStart=/usr/bin/env node server.js
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/lightning-inbox
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
PrivateUsers=true
ProtectHostname=true
ProtectClock=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectProc=invisible
ProcSubset=pid
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
RemoveIPC=true
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources
SystemCallErrorNumber=EPERM
MemoryMax=512M
TasksMax=64
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
```

Do not add `MemoryDenyWriteExecute=true`; the V8 JIT needs writable executable memory.

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable lightning-inbox.service
sudo systemctl start lightning-inbox.service
sudo systemctl status lightning-inbox.service --no-pager
```

## 5. Put nginx in front of the app

For production use the hardened [nginx template](../deploy/nginx.conf.example). The bootstrap HTTP-only block below is for certificate provisioning; it does not provide the production controls on its own.

Bootstrap nginx server block:

```nginx
server {
    listen 80;
    server_name YOUR_APP_DOMAIN;

    location / {
        proxy_pass http://127.0.0.1:3456;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Check and reload:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

## 6. Issue TLS certs

After DNS resolves:

```bash
sudo certbot --nginx -d YOUR_APP_DOMAIN -d mail.YOUR_INBOX_DOMAIN
```

Verify:

```bash
curl -I https://YOUR_APP_DOMAIN
openssl s_client -starttls smtp -connect mail.YOUR_INBOX_DOMAIN:25 -servername mail.YOUR_INBOX_DOMAIN
```

## 7. Install the SMTP receiver

This repo does not receive internet email by itself. You also need an SMTP receiver.

Recommended path:
- use the Haraka scaffold in `../haraka`
- run it on the same VPS
- have it forward mail to `POST http://127.0.0.1:3456/webhook/internal/email`

Haraka-side env example:

```env
LIGHTNING_INBOX_DOMAIN=YOUR_INBOX_DOMAIN
LIGHTNING_INBOX_INTERNAL_ENDPOINT=http://127.0.0.1:3456/webhook/internal/email
LIGHTNING_INBOX_INTERNAL_SECRET=THE_SAME_VALUE_AS_INTERNAL_INGEST_SECRET
```

Then follow the Haraka README to:
- install Haraka
- copy config files
- run `./scripts/preflight.sh`
- start the systemd service
- point MX at the VPS

## 8. Verify the deployment

Health check:

```bash
curl -sS https://YOUR_APP_DOMAIN/health
```

Request a client token:

```bash
curl -sS -X POST https://YOUR_APP_DOMAIN/api/v1/client-tokens/request \
  -H 'content-type: application/json' \
  -d '{"label":"smoke-test"}'
```

Activate after payment:

```bash
curl -sS -X POST https://YOUR_APP_DOMAIN/api/v1/client-tokens/activate \
  -H 'content-type: application/json' \
  -d '{"request_id":"YOUR_REQUEST_ID"}'
```

Create an inbox:

```bash
curl -sS -X POST https://YOUR_APP_DOMAIN/api/v1/inboxes \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer YOUR_CLIENT_TOKEN'
```

Poll codes:

```bash
curl -sS 'https://YOUR_APP_DOMAIN/api/v1/inboxes/access/codes?after=0&limit=100' \
  -H 'Authorization: Bearer YOUR_RETRIEVAL_TOKEN'
```

## 9. Optional GitHub Actions deploy flow

If you keep the staging deploy workflow, configure these GitHub environment secrets:
- `DEPLOY_SSH_HOST`
- `DEPLOY_SSH_PORT`
- `DEPLOY_SSH_USER`
- `DEPLOY_SSH_PRIVATE_KEY`
- `DEPLOY_SSH_KNOWN_HOSTS`
- `DEPLOY_APP_DIR`
- `DEPLOY_SERVICE_NAME`
- `DEPLOY_NODE_BIN` (optional repository variable; absolute path of the Node binary the service runs, defaults to `node`)

The workflow does not store your real domain or production secrets in git.

## 10. Common pitfalls

- forgetting to open inbound port `25`
- pointing MX at the app hostname instead of `mail.YOUR_INBOX_DOMAIN`
- leaving Lightning in mock mode unintentionally
- mismatched `INTERNAL_INGEST_SECRET` and Haraka internal secret
- committing `.env` or local DB files
- running SMTP as root instead of an unprivileged service user

## Security and retention

Read [the security and migration guide](SECURITY.md) before deploying this version. Production disables URL credentials by default; renewal no longer returns retrieval tokens. Content is purged at lease expiry or after 24 hours, whichever comes first.
