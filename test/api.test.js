/**
 * Integration tests for HTTP API endpoints.
 * Uses in-memory DB + supertest-style fetch calls against a real Express app.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const { createDb } = require('../src/models/db');
const { createApp } = require('../src/app');

// Minimal fetch wrapper for testing
async function req(app, server, method, path, body) {
  const port = server.address().port;
  const res = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

describe('Lightning Inbox API', () => {
  let server, app, db;

  before(async () => {
    db = createDb(':memory:');
    ({ app } = createApp({ db, config: { domain: 'test.com', ttlHours: 24 } }));
    await new Promise(resolve => {
      server = app.listen(0, resolve); // random port
    });
  });

  after(() => server.close());

  test('GET /health returns ok', async () => {
    const { status, body } = await req(app, server, 'GET', '/health');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
  });

  test('POST /api/v1/inboxes creates inbox with invoice', async () => {
    const { status, body } = await req(app, server, 'POST', '/api/v1/inboxes');
    assert.equal(status, 201);
    assert.ok(body.inbox_id);
    assert.ok(body.alias);
    assert.ok(body.email.endsWith('@test.com'));
    assert.ok(body.retrieval_token);
    assert.ok(body.invoice);
    assert.equal(body.status, 'awaiting_payment');
    assert.equal(body.amount_sats, 100);
  });

  test('GET /api/v1/inboxes/:id returns 402 before payment', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    const { status, body } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(status, 402);
    assert.equal(body.error, 'Payment required');
  });

  test('GET /api/v1/inboxes/:id/status returns unpaid initially', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    const { status, body } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
    assert.equal(status, 200);
    assert.equal(body.paid, false);
    assert.equal(body.status, 'awaiting_payment');
  });

  test('full flow: create → pay → email → list, claim, ack code', async () => {
    // Create
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    assert.equal(inbox.status, 'awaiting_payment');

    // Simulate payment (dev route)
    const { body: payment } = await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    assert.equal(payment.ok, true);

    // Status should now be paid
    const { body: status } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
    assert.equal(status.paid, true);
    assert.equal(status.status, 'active');

    // Simulate inbound email with a 2FA code
    await req(app, server, 'POST', `/dev/email/${inbox.inbox_id}`, {
      from: 'verify@github.com',
      subject: 'GitHub verification',
      body: 'Your verification code is 998877'
    });

    // List inbox codes without consuming them
    const { body: result } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(result.paid, true);
    assert.equal(result.alias, inbox.alias);
    assert.equal(result.codes.length, 1);
    assert.equal(result.codes[0].code, '998877');
    assert.equal(result.codes[0].subject, 'GitHub verification');
    assert.equal(result.codes[0].claim_token, null);

    // Claim the code for work
    const { status: claimStatus, body: claim } = await req(app, server, 'POST', `/api/v1/inboxes/${inbox.inbox_id}/claims`, {
      message_ids: [result.codes[0].id]
    });
    assert.equal(claimStatus, 201);
    assert.ok(claim.claim_token);
    assert.equal(claim.codes.length, 1);
    assert.equal(claim.codes[0].id, result.codes[0].id);

    // Available list should now be empty while the claim is active
    const { body: result2 } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(result2.codes.length, 0);

    // Claimed view should still expose the code for retry/recovery
    const { body: claimedView } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/claims/${claim.claim_token}`);
    assert.equal(claimedView.codes.length, 1);
    assert.equal(claimedView.codes[0].code, '998877');

    // Acknowledge after successful use
    const { body: ack } = await req(app, server, 'POST', `/api/v1/inboxes/${inbox.inbox_id}/claims/${claim.claim_token}/ack`);
    assert.equal(ack.acknowledged, 1);

    // Claimed messages are gone after ack
    const { status: missingClaimStatus } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/claims/${claim.claim_token}`);
    assert.equal(missingClaimStatus, 404);
  });

  test('POST /webhook/lightning activates inbox by payment hash', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    const { status, body } = await req(app, server, 'POST', '/webhook/lightning', {
      payment_hash: inbox.payment_hash
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);

    const { body: result } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(result.paid, true);
  });

  test('GET /api/v1/inboxes/token/:token supports retrieval by retrieval token', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    await req(app, server, 'POST', `/dev/email/${inbox.inbox_id}`, {
      from: 'verify@example.com',
      subject: 'Login code',
      body: 'Your code is 112233'
    });

    const { status, body } = await req(app, server, 'GET', `/api/v1/inboxes/token/${inbox.retrieval_token}/codes`);
    assert.equal(status, 200);
    assert.equal(body.inbox_id, inbox.inbox_id);
    assert.equal(body.codes[0].code, '112233');
  });

  test('legacy GET /api/v1/inboxes/:id still consumes unread codes', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    await req(app, server, 'POST', `/dev/email/${inbox.inbox_id}`, {
      from: 'verify@example.com',
      subject: 'Legacy code',
      body: 'Your code is 443322'
    });

    const { body: firstRead } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(firstRead.codes.length, 1);
    assert.equal(firstRead.codes[0].code, '443322');

    const { body: secondRead } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(secondRead.codes.length, 0);
  });

  test('POST /api/v1/inboxes/:id/renew preserves alias and issues a new invoice', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    const oldInvoice = inbox.invoice;
    const oldToken = inbox.retrieval_token;

    const { status, body } = await req(app, server, 'POST', `/api/v1/inboxes/${inbox.inbox_id}/renew`);
    assert.equal(status, 200);
    assert.equal(body.inbox_id, inbox.inbox_id);
    assert.equal(body.alias, inbox.alias);
    assert.equal(body.email, inbox.email);
    assert.equal(body.retrieval_token, oldToken);
    assert.equal(body.status, 'awaiting_payment');
    assert.notEqual(body.invoice, oldInvoice);
  });

  test('GET /api/v1/inboxes/nonexistent returns 404', async () => {
    const { status } = await req(app, server, 'GET', '/api/v1/inboxes/does-not-exist');
    assert.equal(status, 404);
  });
});
