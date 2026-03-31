const express = require('express');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { wordlists } = require('bip39');
const InboxModel = require('../models/inbox');
const { createInvoice, checkPayment, SATS_PRICE } = require('../services/lightning');

const BIP39_WORDS = wordlists.english;

function randomWord() {
  return BIP39_WORDS[crypto.randomInt(BIP39_WORDS.length)];
}

function makeFourWordAlias() {
  const words = [];
  for (let i = 0; i < 4; i += 1) {
    words.push(randomWord());
  }
  return words.join('.');
}

function makeRedditAlias() {
  const stem = `${randomWord()}.${randomWord()}`;
  const year = String(1970 + crypto.randomInt(60));
  const suffixLength = 1 + crypto.randomInt(3);
  const suffixChars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let suffix = '';
  for (let i = 0; i < suffixLength; i += 1) {
    suffix += suffixChars[crypto.randomInt(suffixChars.length)];
  }
  return `${stem}_${year}${suffix}`;
}

function normalizeAliasStyle(rawStyle) {
  return rawStyle === 'four_word' ? 'four_word' : 'reddit';
}

function makeAlias(style = 'reddit') {
  return style === 'four_word' ? makeFourWordAlias() : makeRedditAlias();
}

function makeUniqueAlias(db, style, maxAttempts = 25) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const alias = makeAlias(style);
    if (!InboxModel.getInboxByAlias(db, alias)) {
      return alias;
    }
  }
  throw new Error(`Failed to generate unique alias for style ${style}`);
}

function makeRetrievalToken() {
  return crypto.randomBytes(24).toString('hex');
}

function makeOwnershipToken() {
  return `lit_own_${crypto.randomBytes(24).toString('hex')}`;
}

function makeClaimToken() {
  return crypto.randomBytes(16).toString('hex');
}

function resolveInbox(db, params) {
  if (params.token) return InboxModel.getInboxByRetrievalToken(db, params.token);
  return InboxModel.getInbox(db, params.id);
}

function ensureAccessibleInbox(db, params, res, config) {
  const rawInbox = resolveInbox(db, params);
  const inbox = rawInbox
    ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
        gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
      })
    : null;
  if (!inbox) {
    res.status(404).json({ error: 'Inbox not found' });
    return null;
  }
  if (inbox.status === 'archived') {
    res.status(410).json({ error: 'Inbox archived' });
    return null;
  }
  if (inbox.status === 'grace') {
    res.status(402).json({ error: 'Inbox in grace period', status: inbox.status, invoice: inbox.invoice });
    return null;
  }
  if (inbox.status === 'expired') {
    res.status(410).json({ error: 'Inbox expired', status: inbox.status });
    return null;
  }
  if (inbox.status === 'sleeping') {
    res.status(402).json({ error: 'Persistent inbox sleeping', status: inbox.status, invoice: inbox.invoice });
    return null;
  }
  if (!inbox.paid || inbox.status !== 'active') {
    res.status(402).json({ error: 'Payment required', invoice: inbox.invoice });
    return null;
  }
  if (InboxModel.isExpired(inbox)) {
    res.status(410).json({ error: 'Inbox expired' });
    return null;
  }
  return inbox;
}

function enforceInboxOwnership(req, res, inbox) {
  if (!req.auth || req.auth.type !== 'client_token') return true;
  if (!inbox.owner_client_token_id) {
    res.status(404).json({ error: 'Inbox not found' });
    return false;
  }
  if (inbox.owner_client_token_id !== req.auth.client_token_id) {
    res.status(404).json({ error: 'Inbox not found' });
    return false;
  }
  return true;
}

function serializeCode(message, { includeClaimMeta = false } = {}) {
  let candidates = [];
  try {
    candidates = message.code_candidates ? JSON.parse(message.code_candidates) : [];
  } catch {
    candidates = [];
  }
  const base = {
    id: message.id,
    code: message.code,
    candidates,
    from: message.from_address,
    subject: message.subject,
    method: message.extract_method,
    confidence: message.confidence,
    received_at: message.received_at
  };
  if (!includeClaimMeta) return base;
  return {
    ...base,
    claimed_at: message.claimed_at || null,
    claim_token: message.claim_token || null,
    claim_expires_at: message.claim_expires_at || null
  };
}

function inboxEnvelope(inbox) {
  return {
    inbox_id: inbox.id,
    alias: inbox.alias,
    email: inbox.email,
    mode: inbox.mode || 'ephemeral',
    status: inbox.status,
    paid: true,
    expires_at: inbox.lease_expires_at || inbox.expires_at,
    expires_in_seconds: (inbox.lease_expires_at || inbox.expires_at) - Math.floor(Date.now() / 1000)
  };
}

function createRouter({ db, config, requireClientAuth = (_req, _res, next) => next() }) {
  const router = express.Router();
  const { domain, ttlHours, lnbitsUrl, lnbitsKey, webhookUrl, claimTtlSeconds = 120 } = config;

  // POST /api/v1/inboxes — create inbox, get Lightning invoice
  router.post('/', requireClientAuth, async (req, res) => {
    try {
      const mode = req.body?.mode === 'persistent' ? 'persistent' : 'ephemeral';
      const aliasStyle = normalizeAliasStyle(req.body?.alias_style);
      if (mode === 'persistent' && req.auth?.type !== 'client_token') {
        return res.status(401).json({ error: 'Persistent inboxes require a client token' });
      }
      const id = uuidv4();
      const alias = makeUniqueAlias(db, aliasStyle);
      const retrievalToken = makeRetrievalToken();
      const ownershipToken = mode === 'persistent' ? makeOwnershipToken() : null;
      const ownershipTokenHash = ownershipToken ? InboxModel.hashOwnershipToken(ownershipToken) : null;
      const email = `${alias}@${domain}`;
      const expiresAt = Math.floor(Date.now() / 1000) + ttlHours * 3600;

      const { invoice, paymentHash, amountSats, mock } = await createInvoice({
        inboxId: id, webhookUrl, lnbitsUrl, lnbitsKey
      });

      InboxModel.createInbox(db, {
        id,
        alias,
        retrievalToken,
        email,
        invoice,
        paymentHash,
        expiresAt,
        mode,
        ownershipTokenHash,
        ownerClientTokenId: req.auth?.type === 'client_token' ? req.auth.client_token_id : null
      });
      res.status(201).json({
        inbox_id: id,
        alias,
        email,
        retrieval_token: retrievalToken,
        invoice,
        payment_hash: paymentHash,
        amount_sats: amountSats,
        expires_in_hours: ttlHours,
        alias_style: aliasStyle,
        mode,
        ...(ownershipToken ? { ownership_token: ownershipToken } : {}),
        status: 'awaiting_payment',
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      console.error('createInbox error:', err);
      res.status(500).json({ error: 'Failed to create inbox' });
    }
  });

  router.post('/:id/renew', requireClientAuth, async (req, res) => {
    const inbox = resolveInbox(db, req.params);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    if (!enforceInboxOwnership(req, res, inbox)) return;
    if (inbox.status === 'archived') return res.status(409).json({ error: 'Inbox archived' });

    try {
      const leaseExpiresAt = Math.floor(Date.now() / 1000) + ttlHours * 3600;
      const { invoice, paymentHash, amountSats, mock } = await createInvoice({
        inboxId: inbox.id, webhookUrl, lnbitsUrl, lnbitsKey
      });

      InboxModel.renewInbox(db, inbox.id, { invoice, paymentHash, leaseExpiresAt });
      const renewed = InboxModel.getInbox(db, inbox.id);

      res.json({
        inbox_id: renewed.id,
        alias: renewed.alias,
        email: renewed.email,
        retrieval_token: renewed.retrieval_token,
        invoice: renewed.invoice,
        payment_hash: renewed.payment_hash,
        amount_sats: amountSats,
        expires_in_hours: ttlHours,
        status: renewed.status,
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      console.error('renewInbox error:', err);
      res.status(500).json({ error: 'Failed to renew inbox' });
    }
  });

  router.post('/:id/archive', requireClientAuth, (req, res) => {
    const inbox = resolveInbox(db, req.params);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    if (!enforceInboxOwnership(req, res, inbox)) return;
    InboxModel.archiveInbox(db, inbox.id);
    const archived = InboxModel.getInbox(db, inbox.id);
    res.json({
      inbox_id: archived.id,
      alias: archived.alias,
      email: archived.email,
      status: archived.status,
      archived_at: archived.archived_at
    });
  });

  router.post('/renew-by-token', async (req, res) => {
    const ownershipToken = typeof req.body?.ownership_token === 'string' ? req.body.ownership_token.trim() : '';
    if (!ownershipToken) return res.status(400).json({ error: 'ownership_token is required' });

    const rawInbox = InboxModel.getInboxByOwnershipTokenHash(db, InboxModel.hashOwnershipToken(ownershipToken));
    const inbox = rawInbox
      ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
          gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
        })
      : null;
    if (!inbox) return res.status(404).json({ error: 'Persistent inbox not found' });
    if (inbox.mode !== 'persistent') return res.status(404).json({ error: 'Persistent inbox not found' });
    if (inbox.archived_at) return res.status(410).json({ error: 'Persistent inbox released' });

    try {
      const leaseExpiresAt = Math.floor(Date.now() / 1000) + ttlHours * 3600;
      const { invoice, paymentHash, amountSats, mock } = await createInvoice({
        inboxId: inbox.id, webhookUrl, lnbitsUrl, lnbitsKey
      });

      InboxModel.renewInbox(db, inbox.id, { invoice, paymentHash, leaseExpiresAt });
      const renewed = InboxModel.getInbox(db, inbox.id);
      res.json({
        inbox_id: renewed.id,
        alias: renewed.alias,
        email: renewed.email,
        retrieval_token: renewed.retrieval_token,
        invoice: renewed.invoice,
        payment_hash: renewed.payment_hash,
        amount_sats: amountSats,
        expires_in_hours: ttlHours,
        mode: renewed.mode,
        status: renewed.status,
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      console.error('renewPersistentInbox error:', err);
      res.status(500).json({ error: 'Failed to renew persistent inbox' });
    }
  });

  router.get('/ownership/:ownershipToken', (req, res) => {
    const rawInbox = InboxModel.getInboxByOwnershipTokenHash(db, InboxModel.hashOwnershipToken(req.params.ownershipToken));
    const inbox = rawInbox
      ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
          gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
        })
      : null;
    if (!inbox || inbox.mode !== 'persistent') {
      return res.status(404).json({ error: 'Persistent inbox not found' });
    }
    res.json({
      inbox_id: inbox.id,
      alias: inbox.alias,
      email: inbox.email,
      mode: inbox.mode,
      status: inbox.status,
      expires_at: inbox.lease_expires_at || inbox.expires_at,
      last_renewed_at: inbox.last_renewed_at
    });
  });

  router.post('/ownership/:ownershipToken/release', (req, res) => {
    const inbox = InboxModel.getInboxByOwnershipTokenHash(db, InboxModel.hashOwnershipToken(req.params.ownershipToken));
    if (!inbox || inbox.mode !== 'persistent') {
      return res.status(404).json({ error: 'Persistent inbox not found' });
    }
    InboxModel.releasePersistentInbox(db, inbox.id);
    res.json({ ok: true, released: true });
  });

  router.post('/token/:token/archive', requireClientAuth, (req, res) => {
    req.params.id = null;
    const inbox = resolveInbox(db, req.params);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    InboxModel.archiveInbox(db, inbox.id);
    const archived = InboxModel.getInbox(db, inbox.id);
    res.json({
      inbox_id: archived.id,
      alias: archived.alias,
      email: archived.email,
      status: archived.status,
      archived_at: archived.archived_at
    });
  });

  function registerCodeRoutes(prefix, authMiddleware = (_req, _res, next) => next()) {
    router.get(`${prefix}/codes`, authMiddleware, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;
      const pending = InboxModel.getPendingCodes(db, inbox.id);
      res.json({
        ...inboxEnvelope(inbox),
        codes: pending.map(serializeCode)
      });
    });

    router.post(`${prefix}/claims`, authMiddleware, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;

      const messageIds = Array.isArray(req.body?.message_ids) ? req.body.message_ids : [];
      if (messageIds.length === 0) {
        return res.status(400).json({ error: 'message_ids is required' });
      }

      const ttl = Math.max(1, Math.min(3600, parseInt(req.body?.claim_ttl_seconds || claimTtlSeconds, 10) || claimTtlSeconds));
      const claimToken = makeClaimToken();
      const claimExpiresAt = Math.floor(Date.now() / 1000) + ttl;
      const claimed = InboxModel.claimCodes(db, inbox.id, messageIds, claimToken, claimExpiresAt);
      if (claimed.length === 0) {
        return res.status(409).json({ error: 'No messages available to claim' });
      }

      res.status(201).json({
        ...inboxEnvelope(inbox),
        claim_token: claimToken,
        claim_expires_at: claimExpiresAt,
        codes: claimed.map((message) => serializeCode(message, { includeClaimMeta: true }))
      });
    });

    router.get(`${prefix}/claims/:claimToken`, authMiddleware, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;
      const claimed = InboxModel.getClaimedCodes(db, inbox.id, req.params.claimToken);
      if (claimed.length === 0) {
        return res.status(404).json({ error: 'Claim not found or expired' });
      }

      res.json({
        ...inboxEnvelope(inbox),
        claim_token: req.params.claimToken,
        claim_expires_at: claimed[0].claim_expires_at,
        codes: claimed.map((message) => serializeCode(message, { includeClaimMeta: true }))
      });
    });

    router.post(`${prefix}/claims/:claimToken/ack`, authMiddleware, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;
      const messageIds = Array.isArray(req.body?.message_ids) ? req.body.message_ids : null;
      const acked = InboxModel.ackClaimedCodes(db, inbox.id, req.params.claimToken, messageIds);
      if (acked === 0) {
        return res.status(404).json({ error: 'No claimed messages found to acknowledge' });
      }

      res.json({
        ...inboxEnvelope(inbox),
        claim_token: req.params.claimToken,
        acknowledged: acked
      });
    });
  }

  registerCodeRoutes('/token/:token');
  registerCodeRoutes('/:id', requireClientAuth);

  // Legacy compatibility shim: GET consumes unread codes immediately.
  router.get('/token/:token', (req, res) => {
    req.params.id = null;
    const inbox = ensureAccessibleInbox(db, req.params, res, config);
    if (!inbox) return;
    const pending = InboxModel.getPendingCodes(db, inbox.id);
    for (const msg of pending) InboxModel.markRead(db, msg.id);
    res.json({
      ...inboxEnvelope(inbox),
      codes: pending.map(serializeCode)
    });
  });

  router.get('/:id', requireClientAuth, (req, res) => {
    const inbox = ensureAccessibleInbox(db, req.params, res, config);
    if (!inbox) return;
    if (!enforceInboxOwnership(req, res, inbox)) return;
    const pending = InboxModel.getPendingCodes(db, inbox.id);
    for (const msg of pending) InboxModel.markRead(db, msg.id);
    res.json({
      ...inboxEnvelope(inbox),
      codes: pending.map(serializeCode)
    });
  });

  // GET /api/v1/inboxes/:id/status — poll payment status
  router.get('/token/:token/status', async (req, res) => {
    req.params.id = null;
    const rawInbox = resolveInbox(db, req.params);
    const inbox = rawInbox
      ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
          gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
        })
      : null;
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });

    if (!inbox.paid) {
      const paid = await checkPayment({ paymentHash: inbox.payment_hash, lnbitsUrl, lnbitsKey });
      if (paid) {
        InboxModel.markPaid(db, inbox.id);
        const active = InboxModel.getInbox(db, inbox.id);
        return res.json({
          paid: true,
          status: active.status,
          email: active.email,
          alias: active.alias,
          inbox_id: active.id
        });
      }
    }

    res.json({
      paid: !!inbox.paid,
      status: inbox.status,
      alias: inbox.alias,
      email: inbox.paid ? inbox.email : null,
      inbox_id: inbox.id,
      invoice: inbox.paid ? null : inbox.invoice
    });
  });

  router.get('/:id/status', requireClientAuth, async (req, res) => {
    const rawInbox = resolveInbox(db, req.params);
    const inbox = rawInbox
      ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
          gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
        })
      : null;
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    if (!enforceInboxOwnership(req, res, inbox)) return;

    if (!inbox.paid) {
      const paid = await checkPayment({ paymentHash: inbox.payment_hash, lnbitsUrl, lnbitsKey });
      if (paid) {
        InboxModel.markPaid(db, inbox.id);
        const active = InboxModel.getInbox(db, inbox.id);
        return res.json({
          paid: true,
          status: active.status,
          alias: active.alias,
          email: active.email,
          inbox_id: active.id
        });
      }
    }

    res.json({
      paid: !!inbox.paid,
      status: inbox.status,
      alias: inbox.alias,
      email: inbox.paid ? inbox.email : null,
      inbox_id: inbox.id,
      invoice: inbox.paid ? null : inbox.invoice
    });
  });

  return router;
}

module.exports = { createRouter };
