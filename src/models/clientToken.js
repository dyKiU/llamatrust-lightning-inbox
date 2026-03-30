const crypto = require('crypto');

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function createClientTokenRequest(db, {
  id,
  label,
  invoice,
  paymentHash,
  expiresAt = null,
  rateLimitTier = 'default'
}) {
  db.prepare(`
    INSERT INTO client_tokens (
      id, token_hash, label, invoice, payment_hash, created_at,
      expires_at, status, rate_limit_tier, last_used_at
    )
    VALUES (?, NULL, ?, ?, ?, unixepoch(), ?, 'awaiting_payment', ?, NULL)
  `).run(id, label || null, invoice, paymentHash, expiresAt, rateLimitTier);
  return getClientTokenRequest(db, id);
}

function getClientTokenRequest(db, id) {
  return db.prepare('SELECT * FROM client_tokens WHERE id = ?').get(id);
}

function getClientTokenByPaymentHash(db, paymentHash) {
  return db.prepare('SELECT * FROM client_tokens WHERE payment_hash = ?').get(paymentHash);
}

function getActiveClientTokenByHash(db, tokenHash) {
  return db.prepare(`
    SELECT *
    FROM client_tokens
    WHERE token_hash = ?
      AND status = 'active'
      AND (expires_at IS NULL OR expires_at >= unixepoch())
  `).get(tokenHash);
}

function markClientTokenRequestPaidByHash(db, paymentHash) {
  const result = db.prepare(`
    UPDATE client_tokens
    SET status = CASE
      WHEN status = 'active' THEN status
      ELSE 'paid_pending_activation'
    END
    WHERE payment_hash = ?
      AND status IN ('awaiting_payment', 'paid_pending_activation', 'active')
  `).run(paymentHash);
  return result.changes > 0;
}

function activateClientTokenRequest(db, id, {
  tokenHash,
  expiresAt = null
}) {
  const result = db.prepare(`
    UPDATE client_tokens
    SET token_hash = ?, status = 'active', expires_at = ?
    WHERE id = ?
      AND status = 'paid_pending_activation'
      AND token_hash IS NULL
  `).run(tokenHash, expiresAt, id);
  return result.changes > 0;
}

function touchClientToken(db, id) {
  db.prepare('UPDATE client_tokens SET last_used_at = unixepoch() WHERE id = ?').run(id);
}

function listClientTokens(db, limit = 20) {
  return db.prepare(`
    SELECT id, label, created_at, expires_at, status, rate_limit_tier, last_used_at
    FROM client_tokens
    ORDER BY created_at DESC
    LIMIT ?
  `).all(limit);
}

module.exports = {
  hashToken,
  createClientTokenRequest,
  getClientTokenRequest,
  getClientTokenByPaymentHash,
  getActiveClientTokenByHash,
  markClientTokenRequestPaidByHash,
  activateClientTokenRequest,
  touchClientToken,
  listClientTokens
};
