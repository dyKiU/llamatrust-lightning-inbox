/**
 * Dev/demo routes — only mounted in non-production environments.
 * Simulate Lightning payments and inbound emails without real infrastructure.
 */
const express = require('express');
const InboxModel = require('../models/inbox');
const { extractCode, extractFromMime } = require('../services/codeExtractor');

function createRouter({ db }) {
  const router = express.Router();

  // POST /dev/pay/:id — simulate Lightning payment
  router.post('/pay/:id', (req, res) => {
    const inbox = InboxModel.getInbox(db, req.params.id);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    InboxModel.markPaid(db, inbox.id);
    console.log(`🔧 DEV: Payment simulated for ${inbox.email}`);
    res.json({ ok: true, email: inbox.email, message: 'Payment simulated (dev mode)' });
  });

  // POST /dev/email/:id — simulate inbound email (runs through real extractor)
  router.post('/email/:id', express.json(), async (req, res) => {
    const inbox = InboxModel.getInbox(db, req.params.id);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    if (!inbox.paid) return res.status(402).json({ error: 'Inbox not paid yet' });

    const { from = 'test@example.com', subject = 'Test email', body = '', raw_mime } = req.body;
    const result = raw_mime
      ? await extractFromMime(raw_mime)
      : await extractCode({ subject, bodyPlain: body, bodyHtml: null });

    const msgId = InboxModel.addMessage(db, {
      inboxId: inbox.id, from, subject,
      code: result.code, extractMethod: result.method,
      codeCandidates: result.candidates,
      confidence: result.confidence,
      discarded: result.discarded, discardReason: result.reason
    });
    console.log(
      `🔧 DEV: Email simulated → ${inbox.email} (msg #${msgId}) ` +
      `(method=${result.method}, candidates=${result.candidates.length})`
    );
    res.json({ ok: true, message_id: msgId, code: result.code, method: result.method });
  });

  // GET /dev/inboxes — list all inboxes
  router.get('/inboxes', (req, res) => {
    res.json(InboxModel.listInboxes(db));
  });

  return router;
}

module.exports = { createRouter };
