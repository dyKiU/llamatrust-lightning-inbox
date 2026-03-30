/**
 * Tests for inbox model — pure DB operations, no HTTP.
 * Uses in-memory SQLite so tests are fast and isolated.
 */
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const { createDb } = require('../src/models/db');
const InboxModel = require('../src/models/inbox');

describe('Inbox Model', () => {
  let db;

  beforeEach(() => {
    db = createDb(':memory:');
  });

  test('creates an inbox', () => {
    const inbox = InboxModel.createInbox(db, {
      id: 'test-uuid-1234',
      email: 'abcd1234@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'abc123',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    assert.equal(inbox.id, 'test-uuid-1234');
    assert.equal(inbox.email, 'abcd1234@llamatrust.com');
    assert.equal(inbox.paid, 0);
  });

  test('getInbox returns null for unknown id', () => {
    const result = InboxModel.getInbox(db, 'nonexistent');
    assert.equal(result, undefined);
  });

  test('markPaid activates inbox', () => {
    InboxModel.createInbox(db, {
      id: 'pay-test',
      email: 'paytest@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'hash1',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    InboxModel.markPaid(db, 'pay-test');
    const inbox = InboxModel.getInbox(db, 'pay-test');
    assert.equal(inbox.paid, 1);
  });

  test('markPaidByHash activates inbox by payment hash', () => {
    InboxModel.createInbox(db, {
      id: 'hash-test',
      email: 'hashtest@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'myhash123',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const changed = InboxModel.markPaidByHash(db, 'myhash123');
    assert.equal(changed, true);
    const inbox = InboxModel.getInbox(db, 'hash-test');
    assert.equal(inbox.paid, 1);
  });

  test('markPaidByHash returns false for unknown hash', () => {
    const changed = InboxModel.markPaidByHash(db, 'unknown-hash');
    assert.equal(changed, false);
  });

  test('isExpired returns true for past timestamp', () => {
    const inbox = { expires_at: Math.floor(Date.now() / 1000) - 1 };
    assert.equal(InboxModel.isExpired(inbox), true);
  });

  test('isExpired returns false for future timestamp', () => {
    const inbox = { expires_at: Math.floor(Date.now() / 1000) + 86400 };
    assert.equal(InboxModel.isExpired(inbox), false);
  });

  test('addMessage and getMessages', () => {
    InboxModel.createInbox(db, {
      id: 'msg-test',
      email: 'msgtest@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'msghash',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    InboxModel.addMessage(db, {
      inboxId: 'msg-test',
      from: 'verify@twitter.com',
      subject: 'Your code',
      code: '123456',
      extractMethod: 'regex:code-is-digits',
      confidence: 0.9
    });
    const messages = InboxModel.getMessages(db, 'msg-test');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].subject, 'Your code');
    assert.equal(messages[0].from_address, 'verify@twitter.com');
    assert.equal(messages[0].code, '123456');
  });

  test('getPendingCodes returns unread codes only', () => {
    InboxModel.createInbox(db, {
      id: 'pending-test',
      email: 'pending@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'pendinghash',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const msgId = InboxModel.addMessage(db, {
      inboxId: 'pending-test',
      from: 'noreply@github.com',
      subject: 'GitHub OTP',
      code: '847291',
      extractMethod: 'regex:labeled-digits',
      confidence: 0.9
    });
    const pending = InboxModel.getPendingCodes(db, 'pending-test');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].code, '847291');

    // Mark read
    InboxModel.markRead(db, msgId);
    const pending2 = InboxModel.getPendingCodes(db, 'pending-test');
    assert.equal(pending2.length, 0);
  });

  test('deleteExpired removes old inboxes and messages', () => {
    InboxModel.createInbox(db, {
      id: 'expired-test',
      email: 'expired@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'expiredhash',
      expiresAt: Math.floor(Date.now() / 1000) - 1 // already expired
    });
    InboxModel.addMessage(db, {
      inboxId: 'expired-test', from: 'x@y.com', subject: 'hi',
      code: '111222', extractMethod: 'regex:test', confidence: 1
    });
    const removed = InboxModel.deleteExpired(db);
    assert.equal(removed, 1);
    assert.equal(InboxModel.getInbox(db, 'expired-test'), undefined);
  });

  test('getMessages returns empty array for inbox with no messages', () => {
    InboxModel.createInbox(db, {
      id: 'empty-inbox',
      email: 'empty@llamatrust.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'emptyhash',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const messages = InboxModel.getMessages(db, 'empty-inbox');
    assert.equal(messages.length, 0);
  });
});
