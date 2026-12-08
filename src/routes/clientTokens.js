const express = require('express');
const crypto = require('crypto');
const ClientTokenModel = require('../models/clientToken');
const { createInvoice, checkPayment } = require('../services/lightning');

function makeClientTokenId() {
  return crypto.randomUUID();
}

function makeBearerToken() {
  return `lit_${crypto.randomBytes(24).toString('hex')}`;
}

function createRouter({ db, config }) {
  const router = express.Router();
  const {
    lnbitsUrl,
    lnbitsKey,
    webhookUrl,
    clientTokenPriceSats = 5,
    clientTokenTtlDays = 30
  } = config;

  router.post('/request', async (req, res) => {
    try {
      if (db.prepare("SELECT count(*) AS n FROM client_tokens WHERE status = 'awaiting_payment' AND expires_at >= unixepoch()").get().n >= 10000) {
        return res.status(429).set('Retry-After', '60').json({ error: 'Pending request limit reached' });
      }
      const requestId = makeClientTokenId();
      const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 120) : null;
      const rateLimitTier = 'default';
      const expiresAt = Math.floor(Date.now() / 1000) + clientTokenTtlDays * 24 * 3600;
      const { invoice, paymentHash, amountSats, mock } = await createInvoice({
        referenceId: requestId,
        webhookUrl,
        lnbitsUrl,
        lnbitsKey,
        amountSatsOverride: clientTokenPriceSats,
        memo: `Llamatrust client token: ${requestId}`
      });

      ClientTokenModel.createClientTokenRequest(db, {
        id: requestId,
        label,
        invoice,
        paymentHash,
        expiresAt,
        rateLimitTier
      });

      return res.status(201).json({
        request_id: requestId,
        label,
        invoice,
        payment_hash: paymentHash,
        amount_sats: amountSats,
        expires_at: expiresAt,
        status: 'awaiting_payment',
        rate_limit_tier: rateLimitTier,
        payment_mode: mock ? 'mock' : 'lightning',
        ...(mock ? { _dev: { mock: true, note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY for real invoices' } } : {})
      });
    } catch (error) {
      if (error.message === 'client_token_capacity_limit') return res.status(429).set('Retry-After', '60').json({ error: 'Pending request limit reached' });
      console.error('client_token_request_failed');
      return res.status(500).json({ error: 'Failed to request client token' });
    }
  });

  router.post('/activate', async (req, res) => {
    const requestId = req.body?.request_id;
    if (!requestId) return res.status(400).json({ error: 'request_id is required' });

    const tokenRequest = ClientTokenModel.getClientTokenRequest(db, requestId);
    if (!tokenRequest) return res.status(404).json({ error: 'Client token request not found' });
    if (tokenRequest.status === 'active' || tokenRequest.token_hash) {
      return res.status(409).json({ error: 'Client token already activated' });
    }

    let current = tokenRequest;
    if (current.status !== 'paid_pending_activation') {
      const paid = await checkPayment({ paymentHash: current.payment_hash, lnbitsUrl, lnbitsKey });
      if (!paid) {
        return res.status(402).json({
          error: 'Payment required',
          status: current.status,
          invoice: current.invoice
        });
      }
      ClientTokenModel.markClientTokenRequestPaidByHash(db, current.payment_hash);
      current = ClientTokenModel.getClientTokenRequest(db, requestId);
    }

    const rawToken = makeBearerToken();
    const tokenHash = ClientTokenModel.hashToken(rawToken);
    const activated = ClientTokenModel.activateClientTokenRequest(db, requestId, {
      tokenHash,
      expiresAt: current.expires_at || null
    });
    if (!activated) return res.status(409).json({ error: 'Client token already activated' });

    const active = ClientTokenModel.getClientTokenRequest(db, requestId);
    return res.json({
      id: active.id,
      token: rawToken,
      label: active.label,
      status: active.status,
      expires_at: active.expires_at,
      rate_limit_tier: active.rate_limit_tier
    });
  });

  return router;
}

module.exports = { createRouter };
