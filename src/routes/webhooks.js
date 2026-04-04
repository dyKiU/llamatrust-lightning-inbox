const express = require('express');
const crypto = require('crypto');
const InboxModel = require('../models/inbox');
const ClientTokenModel = require('../models/clientToken');
const { extractCode, extractFromMime } = require('../services/codeExtractor');

function requestHeader(req, name) {
  return req.headers[name.toLowerCase()];
}

function requireSharedSecret(req, res, expectedSecret, kind) {
  if (!expectedSecret) return true;
  const provided = requestHeader(req, 'x-webhook-secret');
  if (provided !== expectedSecret) {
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
  if (explicitId) return `${kind}:${explicitId}`;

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
    return { status: 200, body: { ok: true, duplicate: true, status: delivery?.status || 'processed' } };
  }

  const localPart = recipient.split('@')[0]?.trim().toLowerCase();
  if (!localPart) {
    InboxModel.completeWebhookDelivery(db, deliveryId, 'ignored');
    return { status: 200, body: { ok: true, ignored: 'missing_recipient' } };
  }

  const inbox = InboxModel.getInboxByAlias(db, localPart);
  if (!inbox?.paid) {
    InboxModel.completeWebhookDelivery(db, deliveryId, 'ignored');
    return { status: 200, body: { ok: true, ignored: 'unknown_or_unpaid' } };
  }

  try {
    const result = rawMime
      ? await extractFromMime(rawMime, { llmClient })
      : await extractCode({ subject, bodyPlain, bodyHtml }, { llmClient });

    if (result.discarded) {
      console.log(`📧 Discarded (${result.reason}) ← ${from} → ${inbox.email}`);
      InboxModel.addMessage(db, {
        inboxId: inbox.id, from, subject,
        code: null, extractMethod: result.method,
        confidence: result.confidence,
        codeCandidates: result.candidates,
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
      codeCandidates: result.candidates,
      discarded: false
    });

    InboxModel.completeWebhookDelivery(db, deliveryId, 'processed');
    const tag = result.method.startsWith('llm') ? '🤖' : '🔢';
    console.log(
      `📧 ${tag} Extraction stored [${result.method}] → ${inbox.email} ` +
      `(confidence=${result.confidence}, candidates=${result.candidates.length})`
    );
    return { status: 200, body: { ok: true, extracted: true } };
  } catch (err) {
    InboxModel.completeWebhookDelivery(db, deliveryId, 'failed');
    console.error('email webhook processing error:', err);
    return { status: 500, body: { error: 'Failed to process email webhook' } };
  }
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
      console.log(`✅ Lightning payment confirmed → ${inbox.email}`);
      return res.json({ ok: true, kind: 'inbox', email: inbox.email });
    }
    if (clientToken) {
      console.log(`✅ Lightning payment confirmed → client token request ${clientToken.id}`);
      return res.json({ ok: true, kind: 'client_token', request_id: clientToken.id });
    }
    res.json({ ok: true });
  });

  // POST /webhook/email — inbound email (Mailgun format)
  // Mailgun sends: recipient, sender, subject, body-plain, body-html, stripped-text
  router.post('/email', express.urlencoded({ extended: true }), async (req, res) => {
    if (!requireSharedSecret(req, res, emailWebhookSecret, 'email')) return;

    const recipient = req.body.recipient || req.body.To || '';
    const from = req.body.sender || req.body.From || '';
    const subject = req.body.subject || req.body.Subject || '';
    const bodyPlain = req.body['body-plain'] || req.body['stripped-text'] || req.body.TextBody || '';
    const bodyHtml = req.body['body-html'] || req.body.HtmlBody || null;

    // Reject oversized emails (5MB limit)
    const rawSize = Buffer.byteLength(JSON.stringify(req.body));
    if (rawSize > 5 * 1024 * 1024) {
      console.log(`📧 Oversized email rejected (${rawSize} bytes) → ${recipient}`);
      return res.status(413).json({ error: 'Payload too large' });
    }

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

    const rawSize = Buffer.byteLength(JSON.stringify(req.body));
    if (rawSize > 5 * 1024 * 1024) {
      return res.status(413).json({ error: 'Payload too large' });
    }
    if (!recipient) {
      return res.status(400).json({ error: 'Missing recipient' });
    }

    const deliveryId = req.body.delivery_id
      ? `internal-email:${req.body.delivery_id}`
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
