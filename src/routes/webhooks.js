const express = require('express');
const InboxModel = require('../models/inbox');
const { extractCode } = require('../services/codeExtractor');

function createRouter({ db, llmClient = null }) {
  const router = express.Router();

  // POST /webhook/lightning — LNbits payment confirmed
  router.post('/lightning', (req, res) => {
    const { payment_hash } = req.body;
    if (!payment_hash) return res.status(400).json({ error: 'Missing payment_hash' });

    const changed = InboxModel.markPaidByHash(db, payment_hash);
    if (!changed) return res.status(404).json({ error: 'Invoice not found' });

    const inbox = InboxModel.getInboxByPaymentHash(db, payment_hash);
    console.log(`✅ Lightning payment confirmed → ${inbox.email}`);
    res.json({ ok: true, email: inbox.email });
  });

  // POST /webhook/email — inbound email (Mailgun format)
  // Mailgun sends: recipient, sender, subject, body-plain, body-html, stripped-text
  router.post('/email', express.urlencoded({ extended: true }), async (req, res) => {
    // Always ACK immediately — Mailgun retries on non-2xx
    res.status(200).send('ok');

    const recipient = req.body.recipient || req.body.To || '';
    const from = req.body.sender || req.body.From || '';
    const subject = req.body.subject || req.body.Subject || '';

    // Reject oversized emails (5MB limit)
    const rawSize = Buffer.byteLength(JSON.stringify(req.body));
    if (rawSize > 5 * 1024 * 1024) {
      console.log(`📧 Oversized email rejected (${rawSize} bytes) → ${recipient}`);
      return;
    }

    // Match recipient to inbox
    const prefix = recipient.match(/^([a-f0-9]{8})/i)?.[1];
    if (!prefix) return;

    const inbox = db.prepare('SELECT * FROM inboxes WHERE email LIKE ?').get(`${prefix}%`);
    if (!inbox?.paid) return; // silently drop unpaid/unknown

    // Run code extractor
    const email = {
      subject,
      bodyPlain: req.body['body-plain'] || req.body['stripped-text'] || req.body.TextBody || '',
      bodyHtml: req.body['body-html'] || req.body.HtmlBody || null
    };

    const result = await extractCode(email, { llmClient });

    if (result.discarded) {
      console.log(`📧 Discarded (${result.reason}) ← ${from} → ${inbox.email}`);
      InboxModel.addMessage(db, {
        inboxId: inbox.id, from, subject,
        code: null, extractMethod: result.method,
        confidence: result.confidence,
        discarded: true, discardReason: result.reason
      });
      return;
    }

    InboxModel.addMessage(db, {
      inboxId: inbox.id, from, subject,
      code: result.code,
      extractMethod: result.method,
      confidence: result.confidence,
      discarded: false
    });

    const tag = result.method.startsWith('llm') ? '🤖' : '🔢';
    console.log(`📧 ${tag} Code extracted [${result.method}] → ${inbox.email}: ${result.code}`);
  });

  return router;
}

module.exports = { createRouter };
