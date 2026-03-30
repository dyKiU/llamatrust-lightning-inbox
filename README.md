# Llamatrust Lightning Inbox — Prototype 🦞⚡

Disposable email inboxes activated by Lightning micropayment. No account. No KYC. Pay sats, get privacy.

## Quick start

```bash
cd lightning-inbox
npm install
node index.js
```

## Demo flow (dev mode)

```bash
# 1. Create an inbox (get Lightning invoice)
curl -X POST http://localhost:3456/api/v1/inboxes
# → { inbox_id, email, invoice, amount_sats: 100, status: "awaiting_payment" }

# 2. Simulate payment (dev only)
curl -X POST http://localhost:3456/dev/pay/<inbox_id>
# → { ok: true, email: "a3f8c2e1@llamatrust.com" }

# 3. Check inbox
curl http://localhost:3456/api/v1/inboxes/<inbox_id>
# → { email, messages: [] }

# 4. Simulate inbound email (dev only)
curl -X POST http://localhost:3456/dev/email/<inbox_id> \
  -H "Content-Type: application/json" \
  -d '{"from":"service@twitter.com","subject":"Your verification code","body":"Code: 847291"}'

# 5. Check inbox again — message appears
curl http://localhost:3456/api/v1/inboxes/<inbox_id>
```

## API

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/v1/inboxes` | Create inbox, get Lightning invoice |
| GET | `/api/v1/inboxes/:id` | Get messages (requires payment) |
| GET | `/api/v1/inboxes/:id/status` | Poll payment status |
| POST | `/webhook/lightning` | LNbits payment webhook |
| POST | `/webhook/email` | Mailgun/Postmark inbound email webhook |
| POST | `/dev/pay/:id` | Simulate payment (dev only) |
| POST | `/dev/email/:id` | Simulate inbound email (dev only) |

## Production setup

### 1. Lightning (LNbits)
```env
LNBITS_URL=https://your-lnbits.com
LNBITS_INVOICE_KEY=your_invoice_key
WEBHOOK_URL=https://yourdomain.com
INBOX_PRICE_SATS=100
```

### 2. Inbound email (Mailgun)
- Add `llamatrust.com` domain to Mailgun
- Set catch-all route → forward to `POST https://yourdomain.com/webhook/email`
- Mailgun posts parsed email fields to your webhook

### 3. DNS (MX record)
```
MX  llamatrust.com  mxa.mailgun.org  10
MX  llamatrust.com  mxb.mailgun.org  10
```

## Rails integration path
This is a standalone Node prototype to validate the concept.
Rails integration would use:
- `pay` gem or direct Faraday calls to LNbits for invoice generation
- `griddler` gem for inbound email parsing
- Active Record models: `Inbox`, `InboxMessage`
- Sidekiq job to poll/expire unpaid inboxes

## Environment variables
| Var | Default | Description |
|-----|---------|-------------|
| PORT | 3456 | HTTP port |
| INBOX_DOMAIN | llamatrust.com | Email domain |
| INBOX_TTL_HOURS | 24 | Hours until inbox expires |
| INBOX_PRICE_SATS | 100 | Sats per inbox (~£0.04) |
| LNBITS_URL | (mock) | LNbits instance URL |
| LNBITS_INVOICE_KEY | (mock) | LNbits invoice API key |
| WEBHOOK_URL | (none) | Public URL for LNbits webhook |
| NODE_ENV | development | Set to `production` to disable /dev/* routes |
