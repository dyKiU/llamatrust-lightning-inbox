const express = require('express');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { wordlists } = require('bip39');
const { extractBearerToken } = require('../middleware/auth');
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
  const stem = `${randomWord()}.${randomWord()}.${randomWord()}`;
  const year = String(1955 + crypto.randomInt(2004 - 1955));
  const suffixChars = 'abcdef';
  const suffix = suffixChars[crypto.randomInt(suffixChars.length)];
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
    if (!InboxModel.isAliasReserved(db, alias)) {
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

function ensureAccessibleInbox(db, params, res, config, req) {
  const rawInbox = resolveInbox(db, params);
  if (rawInbox && params.id && req && !enforceInboxOwnership(req, res, rawInbox)) return null;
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

function serializeCode(message, { includeClaimMeta = false, claimToken = null } = {}) {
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
    received_at: message.received_at,
    links: JSON.parse(message.links || '[]'),
    authentication: { status: 'unverified', spf: null, dkim: null, dmarc: null },
    content_trust: 'untrusted_email'
  };
  if (!includeClaimMeta) return base;
  return {
    ...base,
    claimed_at: message.claimed_at || null,
    claim_token: claimToken,
    claim_expires_at: message.claim_expires_at || null
  };
}

function leaseExpiry(inbox) {
  const expiresAt = inbox.lease_expires_at || inbox.expires_at || null;
  return {
    expires_at: expiresAt,
    expires_in_seconds: expiresAt ? Math.max(0, expiresAt - Math.floor(Date.now() / 1000)) : null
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

  router.use((req, res, next) => {
    const legacy = /^\/(?:token|ownership)\//.test(req.path) || /\/claims\/[^/]+/.test(req.path);
    if (legacy && !config.allowLegacyTokenUrls) return res.status(410).json({ error: 'Use credential headers; see /llms.txt' });
    if (legacy) res.set('Link', '</llms.txt>; rel="deprecation"');
    next();
  });
  function credential(param, header = 'authorization') {
    return (req, res, next) => {
      if (!req.params[param]) req.params[param] = header === 'authorization' ? extractBearerToken(req) : req.get(header);
      if (!req.params[param]) return res.status(401).json({ error: 'Missing credential header' });
      next();
    };
  }
  const retrievalAuth = credential('token');
  const ownerAuth = credential('ownershipToken');
  const claimAuth = credential('claimToken', 'X-Claim-Token');

  // POST /api/v1/inboxes — create inbox, get Lightning invoice
  router.post('/', requireClientAuth, async (req, res) => {
    try {
      const pending = db.prepare("SELECT count(*) AS n FROM inboxes WHERE status = 'awaiting_payment' AND lease_expires_at >= unixepoch()").get().n;
      const owned = req.auth?.client_token_id ? db.prepare("SELECT count(*) AS n FROM inboxes WHERE owner_client_token_id = ? AND status = 'awaiting_payment' AND lease_expires_at >= unixepoch()").get(req.auth.client_token_id).n : 0;
      if (pending >= 10000 || owned >= 20) return res.status(429).set('Retry-After', '60').json({ error: 'Pending inbox limit reached' });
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
        payment_mode: mock ? 'mock' : 'lightning',
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      if (err.message === 'inbox_capacity_limit') return res.status(429).set('Retry-After', '60').json({ error: 'Pending inbox limit reached' });
      console.error('createInbox error:');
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
        invoice: renewed.invoice,
        payment_hash: renewed.payment_hash,
        amount_sats: amountSats,
        expires_in_hours: ttlHours,
        status: renewed.status,
        payment_mode: mock ? 'mock' : 'lightning',
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      console.error('renewInbox error:');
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

  router.post(['/owner/renew', '/renew-by-token'], async (req, res) => {
    const ownershipToken = extractBearerToken(req) || (typeof req.body?.ownership_token === 'string' ? req.body.ownership_token.trim() : '');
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
        invoice: renewed.invoice,
        payment_hash: renewed.payment_hash,
        amount_sats: amountSats,
        expires_in_hours: ttlHours,
        mode: renewed.mode,
        status: renewed.status,
        payment_mode: mock ? 'mock' : 'lightning',
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (err) {
      console.error('renewPersistentInbox error:');
      res.status(500).json({ error: 'Failed to renew persistent inbox' });
    }
  });

  router.get(['/owner/status', '/ownership/:ownershipToken'], ownerAuth, (req, res) => {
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

  router.post(['/owner/release', '/ownership/:ownershipToken/release'], ownerAuth, (req, res) => {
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

  router.post('/:id/rotate-retrieval-token', requireClientAuth, (req, res) => {
    const inbox = InboxModel.getInbox(db, req.params.id);
    if (!inbox || !enforceInboxOwnership(req, res, inbox)) {
      if (!res.headersSent) res.status(404).json({ error: 'Inbox not found' });
      return;
    }
    if (inbox.archived_at) return res.status(410).json({ error: 'Inbox archived' });
    const token = makeRetrievalToken();
    InboxModel.rotateRetrievalToken(db, inbox.id, token);
    res.json({ inbox_id: inbox.id, retrieval_token: token });
  });

  function registerCodeRoutes(prefix, authMiddleware = (_req, _res, next) => next()) {
    router.get(`${prefix}/codes`, authMiddleware, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config, req);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;
      const validInt = value => typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
      if ((req.query.after !== undefined && !validInt(req.query.after)) ||
          (req.query.limit !== undefined && (!validInt(req.query.limit) || Number(req.query.limit) < 1 || Number(req.query.limit) > 100))) {
        return res.status(400).json({ error: 'after must be a nonnegative integer; limit must be 1..100' });
      }
      const after = req.query.after === undefined ? null : Number(req.query.after);
      const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
      const pending = InboxModel.getPendingCodes(db, inbox.id, { after, limit: limit + 1 });
      const codes = pending.slice(0, limit);
      res.set('Retry-After', '2').json({
        ...inboxEnvelope(inbox), codes: codes.map(serializeCode),
        has_more: pending.length > limit,
        next_after: after === null ? null : (codes.at(-1)?.id ?? after),
        poll_after_seconds: 2
      });
    });

    router.post(`${prefix}/claims`, authMiddleware, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config, req);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;

      const messageIds = Array.isArray(req.body?.message_ids) ? req.body.message_ids : [];
      if (messageIds.length === 0 || messageIds.length > 100 || !messageIds.every(id => Number.isSafeInteger(id) && id > 0)) {
        return res.status(400).json({ error: 'message_ids must contain 1..100 positive integers' });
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
        codes: claimed.map((message) => serializeCode(message, { includeClaimMeta: true, claimToken }))
      });
    });

    router.get([`${prefix}/claim`, `${prefix}/claims/:claimToken`], authMiddleware, claimAuth, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config, req);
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
        codes: claimed.map((message) => serializeCode(message, { includeClaimMeta: true, claimToken: req.params.claimToken }))
      });
    });

    router.post([`${prefix}/claim/ack`, `${prefix}/claims/:claimToken/ack`], authMiddleware, claimAuth, (req, res) => {
      const inbox = ensureAccessibleInbox(db, req.params, res, config, req);
      if (!inbox) return;
      if (prefix === '/:id' && !enforceInboxOwnership(req, res, inbox)) return;
      if (req.body?.message_ids !== undefined && !Array.isArray(req.body.message_ids)) return res.status(400).json({ error: 'Invalid message_ids' });
      const messageIds = Array.isArray(req.body?.message_ids) ? req.body.message_ids : null;
      if (messageIds && (messageIds.length > 100 || !messageIds.every(id => Number.isSafeInteger(id) && id > 0))) return res.status(400).json({ error: 'Invalid message_ids' });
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

  registerCodeRoutes('/access', retrievalAuth);
  registerCodeRoutes('/token/:token');
  registerCodeRoutes('/:id', requireClientAuth);

  // Legacy compatibility shim: GET consumes unread codes immediately.
  router.get('/token/:token', (req, res) => {
    req.params.id = null;
    const inbox = ensureAccessibleInbox(db, req.params, res, config, req);
    if (!inbox) return;
    const pending = InboxModel.getPendingCodes(db, inbox.id);
    for (const msg of pending) InboxModel.markRead(db, msg.id);
    res.json({
      ...inboxEnvelope(inbox),
      codes: pending.map(serializeCode)
    });
  });

  router.get('/:id', requireClientAuth, (req, res) => {
    const inbox = ensureAccessibleInbox(db, req.params, res, config, req);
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
  router.get(['/access/status', '/token/:token/status'], retrievalAuth, async (req, res) => {
    req.params.id = null;
    const rawInbox = resolveInbox(db, req.params);
    const inbox = rawInbox
      ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
          gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
        })
      : null;
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });

    if (!inbox.paid && inbox.status === 'awaiting_payment' && !InboxModel.isExpired(inbox)) {
      const paid = await checkPayment({ paymentHash: inbox.payment_hash, lnbitsUrl, lnbitsKey });
      if (paid) {
        InboxModel.markPaid(db, inbox.id);
        const active = InboxModel.getInbox(db, inbox.id);
        return res.json({
          paid: true,
          status: active.status,
          email: active.email,
          alias: active.alias,
          inbox_id: active.id,
          ...leaseExpiry(active)
        });
      }
    }

    res.json({
      paid: !!inbox.paid,
      status: inbox.status,
      alias: inbox.alias,
      email: inbox.paid ? inbox.email : null,
      inbox_id: inbox.id,
      ...leaseExpiry(inbox),
      invoice: inbox.paid ? null : inbox.invoice
    });
  });

  router.get('/:id/status', requireClientAuth, async (req, res) => {
    const rawInbox = resolveInbox(db, req.params);
    if (rawInbox && req.params.id && !enforceInboxOwnership(req, res, rawInbox)) return;
    const inbox = rawInbox
      ? InboxModel.syncLifecycleStatus(db, rawInbox.id, {
          gracePeriodSeconds: (config.gracePeriodHours || 0) * 3600
        })
      : null;
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    if (!enforceInboxOwnership(req, res, inbox)) return;

    if (!inbox.paid && inbox.status === 'awaiting_payment' && !InboxModel.isExpired(inbox)) {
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
      ...leaseExpiry(inbox),
      invoice: inbox.paid ? null : inbox.invoice
    });
  });

  return router;
}

module.exports = { createRouter };
