# Lightning Inbox

Paid email custody for verification codes and related login signals.

This app provisions inbox aliases, charges a Lightning invoice to activate them, receives inbound mail, extracts likely codes or tokens, and exposes retrieval APIs for agents or other clients.

This README is the practical setup guide for deploying your own fork to another VPS.

## What You Deploy

There are two moving parts:

1. The app in this repo
- HTTP API
- Lightning invoice and payment handling
- inbox lifecycle and retrieval tokens
- code extraction and candidate ranking

2. The SMTP receiver
- receives mail for `YOUR_INBOX_DOMAIN`
- forwards normalized inbound messages to the app
- in this project, the recommended path is the Haraka scaffold in [`../haraka`](../haraka)

Suggested hostname split:

- app URL: `https://YOUR_APP_DOMAIN`
- inbox domain: `YOUR_INBOX_DOMAIN`
- MX host: `mail.YOUR_INBOX_DOMAIN`

Example:

- app URL: `https://inbox.example.net`
- inbox domain: `inbox.example.net`
- MX host: `mail.inbox.example.net`

## Docs

- Self-hosting: [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md)
- Configuration reference: [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md)

## Quick Local Start

```bash
npm install
npm test
node server.js
```

Default local behavior:

- mock Lightning invoices
- no real SMTP unless you wire the Haraka side
- app domain fallback: `inbox.example.test`

## Required VPS Shape

Minimum requirements:

- Ubuntu or similar Linux VPS
- public IPv4
- inbound ports `80`, `443`, and `25`
- Node.js 22
- nginx
- systemd
- certbot

For receive-only SMTP, one VPS is enough for both the app and Haraka.

## DNS Setup

Create these DNS records for your chosen inbox domain:

```dns
YOUR_APP_DOMAIN        A    YOUR_VPS_IP
mail.YOUR_INBOX_DOMAIN A    YOUR_VPS_IP
YOUR_INBOX_DOMAIN      MX   10 mail.YOUR_INBOX_DOMAIN
```

Example:

```dns
inbox.example.net      A    203.0.113.10
mail.inbox.example.net A    203.0.113.10
inbox.example.net      MX   10 mail.inbox.example.net
```

Notes:

- `YOUR_APP_DOMAIN` and `YOUR_INBOX_DOMAIN` can be the same.
- `mail.YOUR_INBOX_DOMAIN` should usually be the actual MX target.
- Wait for the `A` record to resolve publicly before running Certbot.

Useful checks:

```bash
dig +short YOUR_APP_DOMAIN A
dig +short YOUR_INBOX_DOMAIN MX
dig +short mail.YOUR_INBOX_DOMAIN A
```

## HTTPS With Certbot

Once the `A` record resolves to your VPS IP:

1. Put nginx in front of the app for `YOUR_APP_DOMAIN`
2. Run:

```bash
certbot --nginx -d YOUR_APP_DOMAIN -d mail.YOUR_INBOX_DOMAIN
```

This gives you:

- HTTPS for the app
- a cert that Haraka can also reuse for SMTP STARTTLS

Useful checks:

```bash
nginx -t
systemctl reload nginx
curl -I https://YOUR_APP_DOMAIN
```

## App Environment

Create a remote `.env` in your app directory.

Example:

```env
NODE_ENV=production
PORT=3456

INBOX_DOMAIN=YOUR_INBOX_DOMAIN
INBOX_TTL_HOURS=24
INBOX_GRACE_PERIOD_HOURS=24
INBOX_CLAIM_TTL_SECONDS=120

CLIENT_TOKEN_PRICE_SATS=5
CLIENT_TOKEN_TTL_DAYS=30

INBOX_API_KEY=replace-if-you-still-want-a-global-admin-key

INTERNAL_INGEST_SECRET=replace-with-long-random-secret
LIGHTNING_WEBHOOK_SECRET=replace-with-long-random-secret
EMAIL_WEBHOOK_SECRET=replace-with-long-random-secret

LNBITS_URL=https://YOUR_LNBITS_HOST
LNBITS_INVOICE_KEY=YOUR_LNBITS_INVOICE_KEY
WEBHOOK_URL=https://YOUR_APP_DOMAIN
```

Important:

- `INBOX_DOMAIN` should exist only in the server `.env`, not as a hardcoded tracked repo value.
- In production, the app fails closed if required webhook secrets are missing.
- If `LNBITS_URL` or `LNBITS_INVOICE_KEY` is unset, the app stays in mock Lightning mode: invoices are unpayable placeholders (`payment_mode: "mock"`) and `/llms.txt` shows a preview notice that disappears once both are set.

## Install And Run The App

Example app directory:

```text
/srv/lightning-inbox
```

Example service file:

```ini
[Unit]
Description=Lightning Inbox Service
After=network.target

[Service]
Type=simple
WorkingDirectory=/srv/lightning-inbox
EnvironmentFile=/srv/lightning-inbox/.env
ExecStart=/usr/bin/env node server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Then:

```bash
npm ci --omit=dev
systemctl daemon-reload
systemctl enable lightning-inbox.service
systemctl start lightning-inbox.service
systemctl status lightning-inbox.service --no-pager
```

## nginx Example

Example nginx server block:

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

Run Certbot after this is live and DNS resolves.

## SMTP / MX Side

The app does not receive internet email by itself. You also need the SMTP receiver.

Recommended path:

- use the Haraka scaffold in [`../haraka`](../haraka)
- keep Haraka on the same VPS
- have Haraka forward normalized mail to:
  - `POST http://127.0.0.1:3456/webhook/internal/email`

Haraka-side env example:

```env
LIGHTNING_INBOX_DOMAIN=YOUR_INBOX_DOMAIN
LIGHTNING_INBOX_INTERNAL_ENDPOINT=http://127.0.0.1:3456/webhook/internal/email
LIGHTNING_INBOX_INTERNAL_SECRET=THE_SA...CRET
```

For full Haraka details:

- see [`../haraka/README.md`](../haraka/README.md)

### STARTTLS

To enable SMTP STARTTLS, point Haraka at the Let’s Encrypt cert created earlier.

Typical live symlinks:

```bash
ln -sf /etc/letsencrypt/live/YOUR_APP_DOMAIN/privkey.pem /path/to/haraka/config/tls_key.pem
ln -sf /etc/letsencrypt/live/YOUR_APP_DOMAIN/fullchain.pem /path/to/haraka/config/tls_cert.pem
```

Then restart Haraka and confirm:

```bash
openssl s_client -starttls smtp -connect mail.YOUR_INBOX_DOMAIN:25 -servername mail.YOUR_INBOX_DOMAIN
```

## GitHub Actions Deploy Secrets

This repo includes a staging deploy workflow:

- [`.github/workflows/deploy-staging.yml`](.github/workflows/deploy-staging.yml)

Use GitHub environment secrets for the deploy target. The workflow is intentionally generic and does not store your real domain in git.

Required GitHub environment secrets:

- `DEPLOY_SSH_HOST`
- `DEPLOY_SSH_PORT`
- `DEPLOY_SSH_USER`
- `DEPLOY_SSH_PRIVATE_KEY`
- `DEPLOY_SSH_KNOWN_HOSTS`
- `DEPLOY_APP_DIR`
- `DEPLOY_SERVICE_NAME`

What stays off GitHub:

- the live inbox domain
- the live app URL
- LNbits credentials
- webhook secrets
- the VPS `.env`

Those should live on the server or in your GitHub environment secrets, not in tracked repo files.

## Recommended Fork Deployment Flow

For a fresh fork:

1. Fork the repo.
2. Provision a VPS.
3. Install Node 22, nginx, certbot, and systemd basics.
4. Create DNS `A` and `MX` records.
5. Clone your fork to the VPS app directory.
6. Create the remote `.env`.
7. Start the app service.
8. Configure nginx and run Certbot.
9. Set up Haraka for SMTP receive.
10. Add GitHub environment secrets for deploy automation.
11. Push a staging branch and verify deployment.
12. Test end to end:
    - request client token
    - pay invoice
    - activate bearer token
    - create inbox
    - pay inbox
    - receive a real email
    - retrieve code candidates

## Example End-To-End Smoke Test

1. Request a client token:

```bash
curl -sS -X POST https://YOUR_APP_DOMAIN/api/v1/client-tokens/request \
  -H 'content-type: application/json' \
  -d '{"label":"smoke-test"}'
```

2. Pay the returned invoice.

3. Activate the token:

```bash
curl -sS -X POST https://YOUR_APP_DOMAIN/api/v1/client-tokens/activate \
  -H 'content-type: application/json' \
  -d '{"request_id":"YOUR_REQUEST_ID"}'
```

4. Create an inbox:

```bash
curl -sS -X POST https://YOUR_APP_DOMAIN/api/v1/inboxes \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer YOUR_CLIENT_TOKEN'
```

5. Pay the inbox invoice, then use the returned email address.

6. Poll:

```bash
curl -sS 'https://YOUR_APP_DOMAIN/api/v1/inboxes/access/codes?after=0&limit=100' \
  -H 'Authorization: Bearer YOUR_RETRIEVAL_TOKEN'
```

## Notes

- Retrieval includes code candidates, separate untrusted HTTPS links, sender context, confidence, and bounded cursor polling.
- Ephemeral inboxes are lease-based. Persistent inboxes return an `ownership_token`.
- Token custody matters: losing the relevant token can mean losing practical control.
- For short-TTL lifecycle QA, use staging rather than production.

## License

This project is licensed under the [MIT License](LICENSE). You may use, copy,
modify, and distribute it, including for commercial purposes, provided the
copyright and license notices are preserved.

## Disclaimer

This is experimental software provided as-is and without warranty. You are
responsible for its deployment, configuration, security, backups, and legal
compliance. Do not rely on it as the sole means of receiving critical
authentication credentials or recovering account access. See the
[MIT License](LICENSE) for the applicable warranty and liability terms.
## Security and retention

Read [the security and migration guide](docs/SECURITY.md) before deploying this version. Production disables URL credentials by default; renewal no longer returns retrieval tokens. Content is purged at lease expiry or after 24 hours, whichever comes first.
