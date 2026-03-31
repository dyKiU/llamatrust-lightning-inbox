/**
 * Inbox model — all DB operations for inboxes and messages.
 * Pure functions that take a db instance. Easy to test in isolation.
 */

function createInbox(db, { id, email, invoice, paymentHash, expiresAt, ownerClientTokenId = null }) {
  db.prepare(`
    INSERT INTO inboxes (
      id, email, alias, retrieval_token, owner_client_token_id, invoice, payment_hash,
      paid, status, expires_at, lease_expires_at, archived_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'awaiting_payment', ?, ?, NULL)
  `).run(
    id,
    email,
    arguments[1].alias || email.split('@')[0],
    arguments[1].retrievalToken || null,
    ownerClientTokenId,
    invoice,
    paymentHash,
    expiresAt,
    expiresAt
  );
  return getInbox(db, id);
}

function getInbox(db, id) {
  return db.prepare('SELECT * FROM inboxes WHERE id = ?').get(id);
}

function getInboxByRetrievalToken(db, retrievalToken) {
  return db.prepare('SELECT * FROM inboxes WHERE retrieval_token = ?').get(retrievalToken);
}

function getInboxByAlias(db, alias) {
  return db.prepare('SELECT * FROM inboxes WHERE alias = ?').get(alias.toLowerCase());
}

function getInboxByPaymentHash(db, paymentHash) {
  return db.prepare('SELECT * FROM inboxes WHERE payment_hash = ?').get(paymentHash);
}

function deriveLifecycleStatus(inbox, { now = Math.floor(Date.now() / 1000), gracePeriodSeconds = 0 } = {}) {
  if (!inbox) return null;
  if (inbox.archived_at) return 'archived';

  const leaseExpiresAt = inbox.lease_expires_at || inbox.expires_at || 0;
  if (inbox.paid && now <= leaseExpiresAt) return 'active';
  if (inbox.paid && now <= leaseExpiresAt + gracePeriodSeconds) return 'grace';
  if (inbox.paid && now > leaseExpiresAt + gracePeriodSeconds) return 'expired';

  if (!inbox.paid) {
    if (inbox.status === 'grace' && now <= leaseExpiresAt + gracePeriodSeconds) return 'grace';
    if (inbox.status === 'grace' && now > leaseExpiresAt + gracePeriodSeconds) return 'expired';
    if (inbox.status === 'expired') return 'expired';
    if (now <= leaseExpiresAt) return 'awaiting_payment';
    return 'expired';
  }

  return inbox.status || 'awaiting_payment';
}

function syncLifecycleStatus(db, id, { now = Math.floor(Date.now() / 1000), gracePeriodSeconds = 0 } = {}) {
  const inbox = getInbox(db, id);
  if (!inbox) return null;

  const nextStatus = deriveLifecycleStatus(inbox, { now, gracePeriodSeconds });
  const nextPaid = nextStatus === 'active' ? 1 : 0;
  if (inbox.status !== nextStatus || inbox.paid !== nextPaid) {
    db.prepare(`
      UPDATE inboxes
      SET status = ?, paid = ?
      WHERE id = ?
    `).run(nextStatus, nextPaid, id);
    return getInbox(db, id);
  }

  return inbox;
}

function markPaid(db, id) {
  const result = db.prepare(`
    UPDATE inboxes
    SET paid = 1, status = 'active', archived_at = NULL
    WHERE id = ?
  `).run(id);
  return result.changes > 0;
}

function markPaidByHash(db, paymentHash) {
  const result = db.prepare(`
    UPDATE inboxes
    SET paid = 1, status = 'active', archived_at = NULL
    WHERE payment_hash = ?
  `).run(paymentHash);
  return result.changes > 0;
}

function renewInbox(db, id, { invoice, paymentHash, leaseExpiresAt }) {
  const result = db.prepare(`
    UPDATE inboxes
    SET invoice = ?, payment_hash = ?, paid = 0, status = 'awaiting_payment',
        expires_at = ?, lease_expires_at = ?, archived_at = NULL
    WHERE id = ?
  `).run(invoice, paymentHash, leaseExpiresAt, leaseExpiresAt, id);
  return result.changes > 0;
}

function archiveInbox(db, id, archivedAt = Math.floor(Date.now() / 1000)) {
  const result = db.prepare(`
    UPDATE inboxes
    SET paid = 0, status = 'archived', archived_at = ?
    WHERE id = ?
  `).run(archivedAt, id);
  return result.changes > 0;
}

function isExpired(inbox) {
  const leaseExpiresAt = inbox.lease_expires_at || inbox.expires_at;
  return leaseExpiresAt < Math.floor(Date.now() / 1000);
}

function addMessage(db, { inboxId, from, subject, code, extractMethod, confidence, discarded, discardReason }) {
  const result = db.prepare(`
    INSERT INTO messages (
      inbox_id, from_address, subject, code, extract_method, confidence,
      claimed_at, claim_token, claim_expires_at, discarded, discard_reason
    )
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
  `).run(inboxId, from, subject, code || null, extractMethod || null, confidence || 0, discarded ? 1 : 0, discardReason || null);
  return result.lastInsertRowid;
}

function getPendingCodes(db, inboxId) {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(`
    SELECT id, from_address, subject, code, extract_method, confidence, received_at, claimed_at, claim_token, claim_expires_at
    FROM messages
    WHERE inbox_id = ?
      AND discarded = 0
      AND read_at IS NULL
      AND code IS NOT NULL
      AND (claim_expires_at IS NULL OR claim_expires_at < ?)
    ORDER BY received_at DESC
  `).all(inboxId, now);
}

function getClaimedCodes(db, inboxId, claimToken) {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(`
    SELECT id, from_address, subject, code, extract_method, confidence, received_at, claimed_at, claim_token, claim_expires_at
    FROM messages
    WHERE inbox_id = ?
      AND claim_token = ?
      AND read_at IS NULL
      AND claim_expires_at IS NOT NULL
      AND claim_expires_at >= ?
    ORDER BY received_at DESC
  `).all(inboxId, claimToken, now);
}

function claimCodes(db, inboxId, messageIds, claimToken, claimExpiresAt) {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    UPDATE messages
    SET claimed_at = ?, claim_token = ?, claim_expires_at = ?
    WHERE id = ?
      AND inbox_id = ?
      AND discarded = 0
      AND read_at IS NULL
      AND code IS NOT NULL
      AND (claim_expires_at IS NULL OR claim_expires_at < ?)
  `);

  const claimedIds = [];
  for (const messageId of messageIds) {
    const result = stmt.run(now, claimToken, claimExpiresAt, messageId, inboxId, now);
    if (result.changes > 0) claimedIds.push(messageId);
  }

  if (claimedIds.length === 0) return [];
  const placeholders = claimedIds.map(() => '?').join(', ');
  return db.prepare(`
    SELECT id, from_address, subject, code, extract_method, confidence, received_at, claimed_at, claim_token, claim_expires_at
    FROM messages
    WHERE inbox_id = ? AND claim_token = ? AND id IN (${placeholders})
    ORDER BY received_at DESC
  `).all(inboxId, claimToken, ...claimedIds);
}

function ackClaimedCodes(db, inboxId, claimToken, messageIds = null) {
  const now = Math.floor(Date.now() / 1000);
  const baseParams = [now, inboxId, claimToken, now];
  if (!messageIds || messageIds.length === 0) {
    const result = db.prepare(`
      UPDATE messages
      SET read_at = ?, claim_token = NULL, claimed_at = NULL, claim_expires_at = NULL
      WHERE inbox_id = ?
        AND claim_token = ?
        AND read_at IS NULL
        AND claim_expires_at IS NOT NULL
        AND claim_expires_at >= ?
    `).run(...baseParams);
    return result.changes;
  }

  const placeholders = messageIds.map(() => '?').join(', ');
  const result = db.prepare(`
    UPDATE messages
    SET read_at = ?, claim_token = NULL, claimed_at = NULL, claim_expires_at = NULL
    WHERE inbox_id = ?
      AND claim_token = ?
      AND read_at IS NULL
      AND claim_expires_at IS NOT NULL
      AND claim_expires_at >= ?
      AND id IN (${placeholders})
  `).run(...baseParams, ...messageIds);
  return result.changes;
}

// Mark code as read (read-once)
function markRead(db, messageId) {
  db.prepare(`
    UPDATE messages
    SET read_at = unixepoch(), claim_token = NULL, claimed_at = NULL, claim_expires_at = NULL
    WHERE id = ?
  `).run(messageId);
}

function getMessages(db, inboxId) {
  return db.prepare(`
    SELECT id, from_address, subject, code, extract_method, confidence, read_at, claimed_at, claim_token, claim_expires_at, discarded, received_at
    FROM messages WHERE inbox_id = ?
    ORDER BY received_at DESC
  `).all(inboxId);
}

// Delete expired inboxes and their messages (TTL cleanup)
function deleteExpired(db) {
  const now = Math.floor(Date.now() / 1000);
  const expired = db.prepare(`
    SELECT id
    FROM inboxes
    WHERE COALESCE(lease_expires_at, expires_at) < ?
      AND status NOT IN ('expired', 'archived')
  `).all(now);
  for (const { id } of expired) {
    syncLifecycleStatus(db, id, { now });
  }
  return expired.length;
}

function listInboxes(db, limit = 20) {
  return db.prepare('SELECT * FROM inboxes ORDER BY created_at DESC LIMIT ?').all(limit);
}

function reserveWebhookDelivery(db, deliveryId, kind) {
  const result = db.prepare(`
    INSERT OR IGNORE INTO webhook_deliveries (id, kind, status)
    VALUES (?, ?, 'processing')
  `).run(deliveryId, kind);
  return result.changes > 0;
}

function completeWebhookDelivery(db, deliveryId, status = 'processed') {
  db.prepare(`
    UPDATE webhook_deliveries
    SET status = ?
    WHERE id = ?
  `).run(status, deliveryId);
}

function getWebhookDelivery(db, deliveryId) {
  return db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryId);
}

module.exports = {
  createInbox, getInbox, getInboxByRetrievalToken, getInboxByAlias, getInboxByPaymentHash,
  deriveLifecycleStatus, syncLifecycleStatus, markPaid, markPaidByHash, renewInbox, archiveInbox, isExpired,
  addMessage, getPendingCodes, getClaimedCodes, claimCodes, ackClaimedCodes, markRead, getMessages,
  listInboxes, deleteExpired, reserveWebhookDelivery, completeWebhookDelivery, getWebhookDelivery
};
