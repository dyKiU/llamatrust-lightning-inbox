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
      alias: 'mailboxabcd1234',
      retrievalToken: 'retrieval-token-1',
      email: 'abcd1234@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'abc123',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    assert.equal(inbox.id, 'test-uuid-1234');
    assert.equal(inbox.email, 'abcd1234@example.test');
    assert.equal(inbox.alias, 'mailboxabcd1234');
    assert.equal(inbox.retrieval_token, null);
    assert.equal(inbox.retrieval_token_hash, InboxModel.hashOwnershipToken('retrieval-token-1'));
    assert.equal(inbox.status, 'awaiting_payment');
    assert.equal(inbox.paid, 0);
  });

  test('getInbox returns null for unknown id', () => {
    const result = InboxModel.getInbox(db, 'nonexistent');
    assert.equal(result, undefined);
  });

  test('markPaid activates inbox', () => {
    InboxModel.createInbox(db, {
      id: 'pay-test',
      alias: 'paytestalias',
      email: 'paytest@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'hash1',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    InboxModel.markPaid(db, 'pay-test');
    const inbox = InboxModel.getInbox(db, 'pay-test');
    assert.equal(inbox.paid, 1);
    assert.equal(inbox.status, 'active');
  });

  test('markPaidByHash activates inbox by payment hash', () => {
    InboxModel.createInbox(db, {
      id: 'hash-test',
      alias: 'hashtestalias',
      email: 'hashtest@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'myhash123',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const changed = InboxModel.markPaidByHash(db, 'myhash123');
    assert.equal(changed, true);
    const inbox = InboxModel.getInbox(db, 'hash-test');
    assert.equal(inbox.paid, 1);
    assert.equal(inbox.status, 'active');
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
      alias: 'msgtestalias',
      email: 'msgtest@example.test',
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
      confidence: 0.9,
      codeCandidates: [
        { code: '123456', label: 'code-is-digits', confidence: 0.9 },
        { code: '123457', label: 'secondary', confidence: 0.6 }
      ]
    });
    const messages = InboxModel.getMessages(db, 'msg-test');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].subject, 'Your code');
    assert.equal(messages[0].from_address, 'verify@twitter.com');
    assert.equal(messages[0].code, '123456');
    assert.match(messages[0].code_candidates, /123457/);
  });

  test('getPendingCodes returns unread codes only', () => {
    InboxModel.createInbox(db, {
      id: 'pending-test',
      alias: 'pendingalias',
      email: 'pending@example.test',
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

  test('claimCodes and ackClaimedCodes support non-destructive retrieval', () => {
    InboxModel.createInbox(db, {
      id: 'claim-test',
      alias: 'claimalias',
      email: 'claimalias@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'claimhash',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const msgId = InboxModel.addMessage(db, {
      inboxId: 'claim-test',
      from: 'noreply@example.com',
      subject: 'Your login code',
      code: '221144',
      extractMethod: 'regex:labeled-digits',
      confidence: 0.9
    });

    const claimExpiresAt = Math.floor(Date.now() / 1000) + 120;
    const claimed = InboxModel.claimCodes(db, 'claim-test', [msgId], 'claim-token-1', claimExpiresAt);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].claim_token_hash, InboxModel.hashOwnershipToken('claim-token-1'));

    const pendingAfterClaim = InboxModel.getPendingCodes(db, 'claim-test');
    assert.equal(pendingAfterClaim.length, 0);

    const claimedAgain = InboxModel.getClaimedCodes(db, 'claim-test', 'claim-token-1');
    assert.equal(claimedAgain.length, 1);
    assert.equal(claimedAgain[0].id, msgId);

    const acked = InboxModel.ackClaimedCodes(db, 'claim-test', 'claim-token-1');
    assert.equal(acked, 1);

    const messages = InboxModel.getMessages(db, 'claim-test');
    assert.ok(messages[0].read_at);
    assert.equal(messages[0].claim_token_hash, null);
  });

  test('deleteExpired removes old inboxes and messages', () => {
    InboxModel.createInbox(db, {
      id: 'expired-test',
      alias: 'expiredalias',
      email: 'expired@example.test',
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
    const inbox = InboxModel.getInbox(db, 'expired-test');
    assert.equal(inbox.status, 'expired');
    assert.equal(inbox.paid, 0);
  });

  test('getMessages returns empty array for inbox with no messages', () => {
    InboxModel.createInbox(db, {
      id: 'empty-inbox',
      alias: 'emptyalias',
      email: 'empty@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'emptyhash',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const messages = InboxModel.getMessages(db, 'empty-inbox');
    assert.equal(messages.length, 0);
  });

  test('getInboxByRetrievalToken returns inbox', () => {
    InboxModel.createInbox(db, {
      id: 'token-inbox',
      alias: 'tokenalias',
      retrievalToken: 'secret-token',
      email: 'tokenalias@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'tokenhash',
      expiresAt: Math.floor(Date.now() / 1000) + 86400
    });
    const inbox = InboxModel.getInboxByRetrievalToken(db, 'secret-token');
    assert.equal(inbox.id, 'token-inbox');
    assert.equal(inbox.alias, 'tokenalias');
  });

  test('syncLifecycleStatus moves paid inbox into grace and then expired', () => {
    const now = Math.floor(Date.now() / 1000);
    InboxModel.createInbox(db, {
      id: 'lifecycle-test',
      alias: 'lifecyclealias',
      retrievalToken: 'lifecycle-token',
      email: 'lifecyclealias@example.test',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'lifecyclehash',
      expiresAt: now - 60
    });
    db.prepare("UPDATE inboxes SET paid = 1, status = 'active' WHERE id = ?").run('lifecycle-test');

    const grace = InboxModel.syncLifecycleStatus(db, 'lifecycle-test', {
      now,
      gracePeriodSeconds: 3600
    });
    assert.equal(grace.status, 'grace');
    assert.equal(grace.paid, 0);

    const expired = InboxModel.syncLifecycleStatus(db, 'lifecycle-test', {
      now: now + 7200,
      gracePeriodSeconds: 3600
    });
    assert.equal(expired.status, 'expired');
    assert.equal(expired.paid, 0);
  });
});
