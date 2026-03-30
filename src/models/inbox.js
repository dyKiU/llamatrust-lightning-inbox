/**
 * Inbox model — all DB operations for inboxes and messages.
 * Pure functions that take a db instance. Easy to test in isolation.
 */

function createInbox(db, { id, email, invoice, paymentHash, expiresAt }) {
  db.prepare(`
    INSERT INTO inboxes (id, email, invoice, payment_hash, paid, expires_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `).run(id, email, invoice, paymentHash, expiresAt);
  return getInbox(db, id);
}

function getInbox(db, id) {
  return db.prepare('SELECT * FROM inboxes WHERE id = ?').get(id);
}

function getInboxByPaymentHash(db, paymentHash) {
  return db.prepare('SELECT * FROM inboxes WHERE payment_hash = ?').get(paymentHash);
}

function markPaid(db, id) {
  const result = db.prepare('UPDATE inboxes SET paid = 1 WHERE id = ?').run(id);
  return result.changes > 0;
}

function markPaidByHash(db, paymentHash) {
  const result = db.prepare('UPDATE inboxes SET paid = 1 WHERE payment_hash = ?').run(paymentHash);
  return result.changes > 0;
}

function isExpired(inbox) {
  return inbox.expires_at < Math.floor(Date.now() / 1000);
}

function addMessage(db, { inboxId, from, subject, code, extractMethod, confidence, discarded, discardReason }) {
  const result = db.prepare(`
    INSERT INTO messages (inbox_id, from_address, subject, code, extract_method, confidence, discarded, discard_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(inboxId, from, subject, code || null, extractMethod || null, confidence || 0, discarded ? 1 : 0, discardReason || null);
  return result.lastInsertRowid;
}

// Get pending (unread, not discarded) codes
function getPendingCodes(db, inboxId) {
  return db.prepare(`
    SELECT id, from_address, subject, code, extract_method, confidence, received_at
    FROM messages
    WHERE inbox_id = ? AND discarded = 0 AND read_at IS NULL AND code IS NOT NULL
    ORDER BY received_at DESC
  `).all(inboxId);
}

// Mark code as read (read-once)
function markRead(db, messageId) {
  db.prepare('UPDATE messages SET read_at = unixepoch() WHERE id = ?').run(messageId);
}

function getMessages(db, inboxId) {
  return db.prepare(`
    SELECT id, from_address, subject, code, extract_method, confidence, read_at, discarded, received_at
    FROM messages WHERE inbox_id = ?
    ORDER BY received_at DESC
  `).all(inboxId);
}

// Delete expired inboxes and their messages (TTL cleanup)
function deleteExpired(db) {
  const now = Math.floor(Date.now() / 1000);
  const expired = db.prepare('SELECT id FROM inboxes WHERE expires_at < ?').all(now);
  for (const { id } of expired) {
    db.prepare('DELETE FROM messages WHERE inbox_id = ?').run(id);
    db.prepare('DELETE FROM inboxes WHERE id = ?').run(id);
  }
  return expired.length;
}

function listInboxes(db, limit = 20) {
  return db.prepare('SELECT * FROM inboxes ORDER BY created_at DESC LIMIT ?').all(limit);
}

module.exports = {
  createInbox, getInbox, getInboxByPaymentHash,
  markPaid, markPaidByHash, isExpired,
  addMessage, getPendingCodes, markRead, getMessages,
  listInboxes, deleteExpired
};
