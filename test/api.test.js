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
    assert.ok(body.email.endsWith('@test.com'));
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
  });

  test('full flow: create → pay → email → read code (read-once)', async () => {
    // Create
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    assert.equal(inbox.status, 'awaiting_payment');

    // Simulate payment (dev route)
    const { body: payment } = await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    assert.equal(payment.ok, true);

    // Status should now be paid
    const { body: status } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
    assert.equal(status.paid, true);

    // Simulate inbound email with a 2FA code
    await req(app, server, 'POST', `/dev/email/${inbox.inbox_id}`, {
      from: 'verify@github.com',
      subject: 'GitHub verification',
      body: 'Your verification code is 998877'
    });

    // Read inbox — code should be present
    const { body: result } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(result.paid, true);
    assert.equal(result.codes.length, 1);
    assert.equal(result.codes[0].code, '998877');
    assert.equal(result.codes[0].subject, 'GitHub verification');

    // Read again — read-once, code should be gone
    const { body: result2 } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(result2.codes.length, 0);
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

  test('GET /api/v1/inboxes/nonexistent returns 404', async () => {
    const { status } = await req(app, server, 'GET', '/api/v1/inboxes/does-not-exist');
    assert.equal(status, 404);
  });
});
