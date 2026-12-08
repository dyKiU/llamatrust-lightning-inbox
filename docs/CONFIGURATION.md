# Configuration Reference

This document explains the main runtime configuration for Lightning Inbox and the matching SMTP receiver settings.

## App environment variables

### Core app
- `NODE_ENV`
  - `development`, `test`, or `production`
- `PORT`
  - app listen port
  - default in examples: `3456`

- `HOST`
  - listen address; defaults to `127.0.0.1`; expose only through a trusted proxy
- `ALLOW_LEGACY_TOKEN_URLS`
  - production default: disabled; set `1` temporarily only for a controlled migration
- `LLM_EXTRACTION_ENABLED`
  - default: disabled; set `1` to opt into forwarding content to the configured model

### Inbox behavior
- `INBOX_DOMAIN`
  - the domain used for issued inbox addresses
  - example: `inbox.example.net`
- `INBOX_TTL_HOURS`
  - lease duration before grace or expiration logic applies
- `INBOX_GRACE_PERIOD_HOURS`
  - grace window after the main lease
- `INBOX_CLAIM_TTL_SECONDS`
  - lifetime for message claim tokens

### Auth and provisioning
- `INBOX_API_KEY`
  - optional global bearer token model if enabled by your deployment
  - for public multi-client deployments, prefer scoped client token flows instead of relying only on one global token
- `CLIENT_TOKEN_PRICE_SATS`
  - satoshi price for client token requests
- `CLIENT_TOKEN_TTL_DAYS`
  - client token lifetime in days

### Webhook protection
- `INTERNAL_INGEST_SECRET`
  - required for the internal email ingest endpoint
  - must match the SMTP receiver internal secret
- `LIGHTNING_WEBHOOK_SECRET`
  - shared secret for the Lightning webhook
- `EMAIL_WEBHOOK_SECRET`
  - shared secret for external email webhook flows if used

### Lightning backend
- `LNBITS_URL`
  - LNbits base URL
  - if unset, the app remains in mock mode
  - payment mode switch: invoices are real only when both `LNBITS_URL` and
    `LNBITS_INVOICE_KEY` are set. Otherwise invoice responses carry
    `payment_mode: "mock"` (plus `_dev.mock`), invoices are unpayable placeholders,
    and `/` and `/llms.txt` show a "Lightning payments are mocked" preview notice.
    Setting both variables and restarting switches to `payment_mode: "lightning"` and
    removes the notice; no documentation edit is needed.
  - `/llms.txt` also renders `INBOX_TTL_HOURS`, `INBOX_PRICE_SATS`,
    `CLIENT_TOKEN_PRICE_SATS` and `CLIENT_TOKEN_TTL_DAYS` from configuration.
- `LNBITS_INVOICE_KEY`
  - LNbits invoice/admin credential used by the app
- `WEBHOOK_URL`
  - public base URL of the app; `/webhook/lightning` is appended for LNbits settlement callbacks
  - example: `https://YOUR_APP_DOMAIN`

## SMTP receiver environment variables

The included Haraka scaffold uses:
- `LIGHTNING_INBOX_DOMAIN`
  - same value as app `INBOX_DOMAIN`
- `LIGHTNING_INBOX_INTERNAL_ENDPOINT`
  - normally `http://127.0.0.1:3456/webhook/internal/email`
- `LIGHTNING_INBOX_INTERNAL_SECRET`
  - same value as app `INTERNAL_INGEST_SECRET`

## Required production minimum

At minimum, production should set:

```env
NODE_ENV=production
PORT=3456
INBOX_DOMAIN=YOUR_INBOX_DOMAIN
INBOX_TTL_HOURS=24
INBOX_GRACE_PERIOD_HOURS=24
INBOX_CLAIM_TTL_SECONDS=120
INTERNAL_INGEST_SECRET=replace-with-long-random-secret
LIGHTNING_WEBHOOK_SECRET=replace-with-long-random-secret
EMAIL_WEBHOOK_SECRET=replace-with-long-random-secret
WEBHOOK_URL=https://YOUR_APP_DOMAIN
```

If using real Lightning:

```env
LNBITS_URL=https://YOUR_LNBITS_HOST
LNBITS_INVOICE_KEY=YOUR_LNBITS_INVOICE_KEY
```

## Safe local development defaults

Local development can usually use:

```env
NODE_ENV=development
PORT=3456
INBOX_DOMAIN=inbox.example.test
INBOX_TTL_HOURS=24
INBOX_GRACE_PERIOD_HOURS=24
INBOX_CLAIM_TTL_SECONDS=120
WEBHOOK_URL=http://127.0.0.1:3456/webhook/lightning
```

Notes:
- local development often runs in mock Lightning mode
- local development usually does not need a public MX setup
- never reuse production secrets in local `.env`

## GitHub Actions deploy secrets

The staging deploy workflow currently expects:
- `DEPLOY_SSH_HOST`
- `DEPLOY_SSH_PORT`
- `DEPLOY_SSH_USER`
- `DEPLOY_SSH_PRIVATE_KEY`
- `DEPLOY_SSH_KNOWN_HOSTS`
- `DEPLOY_APP_DIR`
- `DEPLOY_SERVICE_NAME`

These are deployment secrets, not app runtime env vars.

## Mapping: app to SMTP receiver

Use matching values like this:

```text
App:
  INBOX_DOMAIN=YOUR_INBOX_DOMAIN
  INTERNAL_INGEST_SECRET=shared-secret

Haraka:
  LIGHTNING_INBOX_DOMAIN=YOUR_INBOX_DOMAIN
  LIGHTNING_INBOX_INTERNAL_ENDPOINT=http://127.0.0.1:3456/webhook/internal/email
  LIGHTNING_INBOX_INTERNAL_SECRET=shared-secret
```

## Suggested operator checklist

- choose `YOUR_APP_DOMAIN`
- choose `YOUR_INBOX_DOMAIN`
- set DNS `A` and `MX`
- set app `.env`
- set SMTP receiver `.env`
- confirm internal secret values match
- verify HTTPS
- verify SMTP receive
- verify Lightning webhook delivery

See [SECURITY.md](SECURITY.md) for fixed input/rate/retention limits, hash migration, polling, and operational controls.
