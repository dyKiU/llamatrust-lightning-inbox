const express = require('express');
const { secretEquals } = require('../middleware/auth');
const crypto = require('crypto');
const InboxModel = require('../models/inbox');
const ClientTokenModel = require('../models/clientToken');
const { extractIsolated } = require('../services/isolatedExtractor');

function requestHeader(req, name) {
  return req.headers[name.toLowerCase()];
}

function requireSharedSecret(req, res, expectedSecret, kind) {
  if (!expectedSecret) return true;
  const provided = requestHeader(req, 'x-webhook-secret');
  if (!secretEquals(provided, expectedSecret)) {
    res.status(401).json({ error: `Unauthorized ${kind} webhook` });
    return false;
  }
  return true;
}

function deriveDeliveryId(kind, req, fields = []) {
  const explicitId =
    requestHeader(req, 'x-delivery-id') ||
    requestHeader(req, 'x-mailgun-event-id') ||
    requestHeader(req, 'x-postmark-message-id');
  if (explicitId) return `${kind}:${crypto.createHash('sha256').update(explicitId).digest('hex')}`;

  const hash = crypto.createHash('sha256');
  hash.update(kind);
  for (const field of fields) hash.update(`|${field || ''}`);
  return `${kind}:${hash.digest('hex')}`;
}

async function processInboundEmail({
  db,
  llmClient,
  deliveryId,
  recipient,
  from,
  subject,
  bodyPlain,
  bodyHtml,
  rawMime
}) {
  if (!InboxModel.reserveWebhookDelivery(db, deliveryId, 'email')) {
    const delivery = InboxModel.getWebhookDelivery(db, deliveryId);
    return delivery?.status === 'processing'
      ? { status: 503, body: { error: 'Delivery still processing' } }
      : { status: 200, body: { ok: true, duplicate: true, status: delivery?.status || 'processed' } };
  }

  const localPart = recipient.split('@')[0]?.trim().toLowerCase();
  if (!localPart) {
    InboxModel.completeWebhookDelivery(db, deliveryId, 'ignored');
    return { status: 200, body: { ok: true, ignored: 'missing_recipient' } };
  }

  const inbox = InboxModel.getInboxByAlias(db, localPart);
  const current = inbox ? InboxModel.syncLifecycleStatus(db, inbox.id) : null;
  if (!current?.paid || current.status !== 'active') {
    InboxModel.completeWebhookDelivery(db, deliveryId, 'ignored');
    return { status: 200, body: { ok: true, ignored: inbox ? 'inactive_inbox' : 'unknown_or_unpaid' } };
  }

  try {
    InboxModel.purgeOldMessages(db);
    const count = db.prepare('SELECT count(*) AS n FROM messages WHERE inbox_id = ?').get(inbox.id).n;
    if (count >= 500) {
      InboxModel.completeWebhookDelivery(db, deliveryId, 'failed');
      return { status: 503, body: { error: 'Mailbox capacity reached' } };
    }
    const result = await extractIsolated({ rawMime, email: { subject, bodyPlain, bodyHtml },
      llmConfig: llmClient ? { url: llmClient.url, apiKey: llmClient.apiKey } : null });
    // Release/expiry can happen while the worker runs. Recheck before storing.
    const latest = InboxModel.syncLifecycleStatus(db, inbox.id);
    if (!latest?.paid || latest.status !== 'active') {
      InboxModel.completeWebhookDelivery(db, deliveryId, 'ignored');
      return { status: 200, body: { ok: true, ignored: 'inactive_inbox' } };
    }

    if (db.prepare('SELECT count(*) AS n FROM messages WHERE inbox_id = ?').get(inbox.id).n >= 500) {
      InboxModel.completeWebhookDelivery(db, deliveryId, 'failed');
      return { status: 503, body: { error: 'Mailbox capacity reached' } };
    }

    if (result.discarded) {
      console.log('email_discarded');
      InboxModel.addMessage(db, {
        inboxId: inbox.id, from, subject,
        code: null, extractMethod: result.method,
        confidence: result.confidence,
        codeCandidates: result.candidates, links: result.links || [],
        discarded: true, discardReason: result.reason
      });
      InboxModel.completeWebhookDelivery(db, deliveryId, 'processed');
      return { status: 200, body: { ok: true, discarded: true } };
    }

    InboxModel.addMessage(db, {
      inboxId: inbox.id, from, subject,
      code: result.code,
      extractMethod: result.method,
      confidence: result.confidence,
      codeCandidates: result.candidates, links: result.links || [],
      discarded: false
    });

    InboxModel.completeWebhookDelivery(db, deliveryId, 'processed');
    console.log('email_extraction_stored');
    return { status: 200, body: { ok: true, extracted: true } };
  } catch (err) {
    InboxModel.completeWebhookDelivery(db, deliveryId, 'failed');
    console.error('email_processing_failed');
    return { status: err.status === 503 || err.message === 'mailbox_capacity_limit' ? 503 : 500, body: { error: 'Failed to process email webhook' } };
  }
}

function validateEmail(res, config, fields) {
  const limits = { recipient: 320, from: 1024, subject: 1024, bodyPlain: 65536, bodyHtml: 65536, rawMime: 256 * 1024 };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && typeof value !== 'string') {
      res.status(400).json({ error: 'Email fields must be strings' }); return false;
    }
    if (Buffer.byteLength(value || '', 'utf8') > limits[key]) {
      res.status(413).json({ error: 'Email field too large' }); return false;
    }
  }
  const recipient = fields.recipient || '';
  if (!/^[a-z0-9._-]+@[^@\s]+$/i.test(recipient) || recipient.split('@')[1].toLowerCase() !== config.domain.toLowerCase()) {
    res.status(400).json({ error: 'Invalid recipient domain or address' }); return false;
  }
  return true;
}

function createRouter({ db, llmClient = null, config = {} }) {
  const router = express.Router();
  const { lightningWebhookSecret = null, emailWebhookSecret = null, internalIngestSecret = null } = config;

  // POST /webhook/lightning — LNbits payment confirmed
  router.post('/lightning', (req, res) => {
    if (!requireSharedSecret(req, res, lightningWebhookSecret, 'lightning')) return;
    const { payment_hash } = req.body;
    if (!payment_hash) return res.status(400).json({ error: 'Missing payment_hash' });

    const deliveryId = deriveDeliveryId('lightning', req, [payment_hash]);
    if (!InboxModel.reserveWebhookDelivery(db, deliveryId, 'lightning')) {
      const delivery = InboxModel.getWebhookDelivery(db, deliveryId);
      return res.json({ ok: true, duplicate: true, status: delivery?.status || 'processed' });
    }

    const changed = InboxModel.markPaidByHash(db, payment_hash) || ClientTokenModel.markClientTokenRequestPaidByHash(db, payment_hash);
    if (!changed) {
      InboxModel.completeWebhookDelivery(db, deliveryId, 'missing');
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const inbox = InboxModel.getInboxByPaymentHash(db, payment_hash);
    const clientToken = ClientTokenModel.getClientTokenByPaymentHash(db, payment_hash);
    InboxModel.completeWebhookDelivery(db, deliveryId, 'processed');
    if (inbox) {
      console.log('inbox_payment_confirmed');
      return res.json({ ok: true, kind: 'inbox', email: inbox.email });
    }
    if (clientToken) {
      console.log('client_token_payment_confirmed');
      return res.json({ ok: true, kind: 'client_token', request_id: clientToken.id });
    }
    res.json({ ok: true });
  });

  // POST /webhook/email — inbound email (Mailgun format)
  // Mailgun sends: recipient, sender, subject, body-plain, body-html, stripped-text
  router.post('/email', express.urlencoded({ extended: false, limit: '512kb', parameterLimit: 20 }), async (req, res) => {
    if (!requireSharedSecret(req, res, emailWebhookSecret, 'email')) return;

    const recipient = req.body.recipient || req.body.To || '';
    const from = req.body.sender || req.body.From || '';
    const subject = req.body.subject || req.body.Subject || '';
    const bodyPlain = req.body['body-plain'] || req.body['stripped-text'] || req.body.TextBody || '';
    const bodyHtml = req.body['body-html'] || req.body.HtmlBody || null;

    if (!validateEmail(res, config, { recipient, from, subject, bodyPlain, bodyHtml })) return;

    const deliveryId = deriveDeliveryId('email', req, [recipient, from, subject, bodyPlain, bodyHtml]);
    const result = await processInboundEmail({
      db,
      llmClient,
      deliveryId,
      recipient,
      from,
      subject,
      bodyPlain,
      bodyHtml
    });
    return res.status(result.status).json(result.body);
  });

  // POST /webhook/internal/email — normalized local SMTP bridge payload
  router.post('/internal/email', async (req, res) => {
    if (!requireSharedSecret(req, res, internalIngestSecret, 'internal email')) return;

    const recipient = req.body.recipient || '';
    const from = req.body.sender || req.body.from || '';
    const subject = req.body.subject || '';
    const bodyPlain = req.body.body_plain || req.body.bodyPlain || '';
    const bodyHtml = req.body.body_html || req.body.bodyHtml || null;
    const rawMime = req.body.raw_mime || null;

    if (!validateEmail(res, config, { recipient, from, subject, bodyPlain, bodyHtml, rawMime })) return;
    if (!recipient) {
      return res.status(400).json({ error: 'Missing recipient' });
    }

    if (req.body.delivery_id !== undefined && (typeof req.body.delivery_id !== 'string' || req.body.delivery_id.length > 256)) return res.status(400).json({ error: 'Invalid delivery_id' });
    const deliveryId = req.body.delivery_id
      ? `internal-email:${crypto.createHash('sha256').update(req.body.delivery_id).digest('hex')}`
      : deriveDeliveryId('internal-email', req, [recipient, from, subject, bodyPlain, rawMime || bodyHtml]);

    const result = await processInboundEmail({
      db,
      llmClient,
      deliveryId,
      recipient,
      from,
      subject,
      bodyPlain,
      bodyHtml,
      rawMime
    });
    return res.status(result.status).json(result.body);
  });

  return router;
}

module.exports = { createRouter };
