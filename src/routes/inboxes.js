const express = require('express');
const { v4: uuidv4 } = require('uuid');
const InboxModel = require('../models/inbox');
const { createInvoice, checkPayment, SATS_PRICE } = require('../services/lightning');

function createRouter({ db, config }) {
  const router = express.Router();
  const { domain, ttlHours, lnbitsUrl, lnbitsKey, webhookUrl } = config;

  // POST /api/v1/inboxes — create inbox, get Lightning invoice
  router.post('/', async (req, res) => {
    try {
      const id = uuidv4();
      const email = `${id.slice(0, 8)}@${domain}`;
      const expiresAt = Math.floor(Date.now() / 1000) + ttlHours * 3600;

      const { invoice, paymentHash, amountSats, mock } = await createInvoice({
        inboxId: id, webhookUrl, lnbitsUrl, lnbitsKey
      });

      InboxModel.createInbox(db, { id, email, invoice, paymentHash, expiresAt });

      res.status(201).json({
        inbox_id: id,
        email,
        invoice,
        payment_hash: paymentHash,
        amount_sats: amountSats,
        expires_in_hours: ttlHours,
        status: 'awaiting_payment',
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      console.error('createInbox error:', err);
      res.status(500).json({ error: 'Failed to create inbox' });
    }
  });

  // GET /api/v1/inboxes/:id — poll for pending codes (read-once)
  router.get('/:id', (req, res) => {
    const inbox = InboxModel.getInbox(db, req.params.id);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    if (!inbox.paid) return res.status(402).json({ error: 'Payment required', invoice: inbox.invoice });
    if (InboxModel.isExpired(inbox)) return res.status(410).json({ error: 'Inbox expired' });

    const pending = InboxModel.getPendingCodes(db, inbox.id);

    // Mark all returned codes as read (read-once)
    for (const msg of pending) InboxModel.markRead(db, msg.id);

    res.json({
      inbox_id: inbox.id,
      email: inbox.email,
      paid: true,
      expires_at: inbox.expires_at,
      expires_in_seconds: inbox.expires_at - Math.floor(Date.now() / 1000),
      codes: pending.map(m => ({
        code: m.code,
        from: m.from_address,
        subject: m.subject,
        method: m.extract_method,
        confidence: m.confidence,
        received_at: m.received_at
      }))
    });
  });

  // GET /api/v1/inboxes/:id/status — poll payment status
  router.get('/:id/status', async (req, res) => {
    const inbox = InboxModel.getInbox(db, req.params.id);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });

    if (!inbox.paid) {
      const paid = await checkPayment({ paymentHash: inbox.payment_hash, lnbitsUrl, lnbitsKey });
      if (paid) {
        InboxModel.markPaid(db, inbox.id);
        return res.json({ paid: true, email: inbox.email, inbox_id: inbox.id });
      }
    }

    res.json({
      paid: !!inbox.paid,
      email: inbox.paid ? inbox.email : null,
      inbox_id: inbox.id,
      invoice: inbox.paid ? null : inbox.invoice
    });
  });

  return router;
}

module.exports = { createRouter };
