/**
 * Integration tests for HTTP API endpoints.
 * Uses in-memory DB + supertest-style fetch calls against a real Express app.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const { createDb } = require('../src/models/db');
const { createApp } = require('../src/app');
const InboxModel = require('../src/models/inbox');

const FOUR_WORD_ALIAS = /^[a-z]+(?:\.[a-z]+){3}$/;
const REDDIT_ALIAS = /^[a-z]+\.[a-z]+\.[a-z]+_(19(5[5-9]|[6-9][0-9])|200[0-3])[a-f]$/;

// Minimal fetch wrapper for testing
async function req(app, server, method, path, body, headers = {}) {
  const port = server.address().port;
  const res = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

describe('Lightning Inbox API', () => {
  let server, app, db;

  before(async () => {
    db = createDb(':memory:');
    ({ app } = createApp({
      db,
      config: {
        domain: 'test.com',
        ttlHours: 24,
        gracePeriodHours: 24,
        lightningWebhookSecret: 'lightning-secret',
        emailWebhookSecret: 'email-secret',
        internalIngestSecret: 'internal-secret',
        devRoutesEnabled: true
      }
    }));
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

  test('GET / renders llms.txt with configured domain', async () => {
    const port = server.address().port;
    const res = await fetch(`http://localhost:${port}/`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /https:\/\/test\.com\/api\/v1\/client-tokens\/request/);
    assert.match(text, /word\.word\.word_1988a@test\.com/);
    assert.doesNotMatch(text, /\{\{INBOX_DOMAIN\}\}|\{\{BASE_URL\}\}/);
  });

  test('GET /llms.txt renders llms.txt with configured domain', async () => {
    const port = server.address().port;
    const res = await fetch(`http://localhost:${port}/llms.txt`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /GET https:\/\/test\.com\/health/);
    assert.match(text, /"domain": "test\.com"/);
    assert.doesNotMatch(text, /\{\{INBOX_DOMAIN\}\}|\{\{BASE_URL\}\}/);
  });

  test('POST /api/v1/inboxes creates inbox with invoice', async () => {
    const { status, body } = await req(app, server, 'POST', '/api/v1/inboxes');
    assert.equal(status, 201);
    assert.ok(body.inbox_id);
    assert.ok(body.alias);
    assert.match(body.alias, REDDIT_ALIAS);
    assert.ok(body.email.endsWith('@test.com'));
    assert.ok(body.retrieval_token);
    assert.ok(body.invoice);
    assert.equal(body.status, 'awaiting_payment');
    assert.equal(body.amount_sats, 100);
    assert.equal(body.alias_style, 'reddit');
  });

  test('POST /api/v1/inboxes supports explicit four-word alias style', async () => {
    const { status, body } = await req(app, server, 'POST', '/api/v1/inboxes', {
      alias_style: 'four_word'
    });
    assert.equal(status, 201);
    assert.match(body.alias, FOUR_WORD_ALIAS);
    assert.equal(body.alias_style, 'four_word');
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
    assert.match(result.alias, REDDIT_ALIAS);
    assert.equal(result.codes.length, 1);
    assert.equal(result.codes[0].code, '998877');
    assert.equal(result.codes[0].subject, 'GitHub verification');
    assert.ok(!Object.hasOwn(result.codes[0], 'claim_token'));
    assert.ok(!Object.hasOwn(result.codes[0], 'claim_expires_at'));
    assert.ok(!Object.hasOwn(result.codes[0], 'claimed_at'));

    // Claim the code for work
    const { status: claimStatus, body: claim } = await req(app, server, 'POST', `/api/v1/inboxes/${inbox.inbox_id}/claims`, {
      message_ids: [result.codes[0].id]
    });
    assert.equal(claimStatus, 201);
    assert.ok(claim.claim_token);
    assert.equal(claim.codes.length, 1);
    assert.equal(claim.codes[0].id, result.codes[0].id);
    assert.equal(claim.codes[0].claim_token, claim.claim_token);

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
    const port = server.address().port;
    const res = await fetch(`http://localhost:${port}/webhook/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': 'lightning-secret'
      },
      body: JSON.stringify({ payment_hash: inbox.payment_hash })
    });
    const body = await res.json();
    const status = res.status;
    assert.equal(status, 200);
    assert.equal(body.ok, true);

    const { body: result } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert.equal(result.paid, true);
  });

  test('webhooks reject missing shared secret', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    const port = server.address().port;

    const lightningRes = await fetch(`http://localhost:${port}/webhook/lightning`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payment_hash: inbox.payment_hash })
    });
    assert.equal(lightningRes.status, 401);

    const emailRes = await fetch(`http://localhost:${port}/webhook/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        recipient: inbox.email,
        sender: 'verify@example.com',
        subject: 'Code',
        'body-plain': 'Your verification code is 123456'
      })
    });
    assert.equal(emailRes.status, 401);
  });

  test('email webhook is idempotent for duplicate deliveries', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    const port = server.address().port;
    const params = new URLSearchParams({
      recipient: inbox.email,
      sender: 'verify@example.com',
      subject: 'Your code',
      'body-plain': 'Your verification code is 556677'
    });

    const first = await fetch(`http://localhost:${port}/webhook/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Webhook-Secret': 'email-secret',
        'X-Delivery-Id': 'delivery-123'
      },
      body: params
    });
    assert.equal(first.status, 200);

    const second = await fetch(`http://localhost:${port}/webhook/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Webhook-Secret': 'email-secret',
        'X-Delivery-Id': 'delivery-123'
      },
      body: params
    });
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.duplicate, true);

    const { body: codes } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codes.codes.length, 1);
    assert.equal(codes.codes[0].code, '556677');
  });

  test('internal inbound email endpoint accepts normalized local payloads', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    const port = server.address().port;

    const res = await fetch(`http://localhost:${port}/webhook/internal/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': 'internal-secret'
      },
      body: JSON.stringify({
        delivery_id: 'local-bridge-1',
        recipient: inbox.email,
        from: 'noreply@example.com',
        subject: 'Normalized code',
        body_plain: 'Your verification code is 778899'
      })
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);

    const { body: codes } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codes.codes.length, 1);
    assert.equal(codes.codes[0].code, '778899');
    assert.deepEqual(codes.codes[0].candidates.map((candidate) => candidate.code), ['778899']);
  });

  test('successful webhook extraction logs do not include plaintext code values', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    const port = server.address().port;

    const originalLog = console.log;
    const observed = [];
    console.log = (...args) => {
      observed.push(args.join(' '));
    };

    try {
      const res = await fetch(`http://localhost:${port}/webhook/internal/email`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': 'internal-secret'
        },
        body: JSON.stringify({
          delivery_id: 'log-redaction-1',
          recipient: inbox.email,
          from: 'verify@example.com',
          subject: 'Verification code',
          body_plain: 'Your verification code is 778899'
        })
      });
      assert.equal(res.status, 200);
    } finally {
      console.log = originalLog;
    }

    const extractionLine = observed.find((line) => line.includes('email_extraction_stored'));
    assert.ok(extractionLine);
    assert.doesNotMatch(extractionLine, /778899/);
    assert.doesNotMatch(extractionLine, /verify@example.com|@test.com/);
  });

  test('code listing returns candidate arrays for forwarded multi-code messages', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    const port = server.address().port;

    const res = await fetch(`http://localhost:${port}/webhook/internal/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': 'internal-secret'
      },
      body: JSON.stringify({
        delivery_id: 'forwarded-multi-code-1',
        recipient: inbox.email,
        from: 'noreply@example.com',
        subject: 'Fwd: codes',
        body_plain: `---------- Forwarded message ---------
From: Example <verify@example.com>
Subject: code

here are the codes:

842-ABC
842-ABD`
      })
    });
    assert.equal(res.status, 200);

    const { body: codes } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codes.codes.length, 1);
    assert.equal(codes.codes[0].code, '842-ABC');
    assert.deepEqual(codes.codes[0].candidates.map((candidate) => candidate.code), ['842-ABC', '842-ABD']);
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
    assert.equal(body.retrieval_token, undefined);
    assert.ok(InboxModel.getInboxByRetrievalToken(db, oldToken));
    assert.equal(body.status, 'awaiting_payment');
    assert.notEqual(body.invoice, oldInvoice);
  });

  test('GET /api/v1/inboxes/nonexistent returns 404', async () => {
    const { status } = await req(app, server, 'GET', '/api/v1/inboxes/does-not-exist');
    assert.equal(status, 404);
  });

  // MIME wiring — /webhook/internal/email with raw_mime field

  test('internal email webhook uses extractFromMime when raw_mime is present', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    const port = server.address().port;

    const rawMime = [
      'Subject: Your verification code',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="test-mime-wiring-1"',
      '',
      '--test-mime-wiring-1',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Fallback plain text',
      '--test-mime-wiring-1',
      'Content-Type: text/html; charset=UTF-8',
      '',
      '<div><p>Your verification code is <strong>913728</strong></p></div>',
      '--test-mime-wiring-1--',
    ].join('\r\n');

    const res = await fetch(`http://localhost:${port}/webhook/internal/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'internal-secret' },
      body: JSON.stringify({
        delivery_id: 'mime-wiring-1',
        recipient: inbox.email,
        from: 'verify@example.com',
        raw_mime: rawMime
      })
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    const { body: codes } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codes.codes.length, 1);
    assert.equal(codes.codes[0].code, '913728');
  });

  test('internal email webhook falls back to body fields when raw_mime absent', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);
    const port = server.address().port;

    const res = await fetch(`http://localhost:${port}/webhook/internal/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'internal-secret' },
      body: JSON.stringify({
        delivery_id: 'mime-fallback-1',
        recipient: inbox.email,
        from: 'verify@example.com',
        subject: 'Fallback path',
        body_plain: 'Your code is 556644'
      })
    });
    assert.equal(res.status, 200);

    const { body: codes } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codes.codes[0].code, '556644');
  });

  // MIME wiring — /dev/email/:id simulation with raw_mime field

  test('dev email simulation uses extractFromMime when raw_mime provided', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);

    const rawMime = [
      'Subject: Related start root',
      'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary="dev-mime-1"; type="text/html"; start="<root>"',
      '',
      '--dev-mime-1',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-ID: <fallback>',
      '',
      'Fallback 111111',
      '--dev-mime-1',
      'Content-Type: text/html; charset=UTF-8',
      'Content-ID: <root>',
      '',
      '<div>Your code is <strong>819273</strong></div>',
      '--dev-mime-1--',
    ].join('\r\n');

    const { status, body } = await req(app, server, 'POST', `/dev/email/${inbox.inbox_id}`, {
      raw_mime: rawMime
    });
    assert.equal(status, 200);
    assert.equal(body.code, '819273');

    const { body: codes } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codes.codes[0].code, '819273');
  });

  test('dev email simulation exercises multipart/related root selection via raw_mime', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/dev/pay/${inbox.inbox_id}`);

    // Plain part has a plausible code but HTML root part has the real one.
    // Without MIME root selection the plain code would win.
    const rawMime = [
      'Subject: Login code',
      'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary="dev-mime-2"; type="text/html"; start="<html-root>"',
      '',
      '--dev-mime-2',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-ID: <text-part>',
      '',
      'Fallback code 111111',
      '--dev-mime-2',
      'Content-Type: text/html; charset=UTF-8',
      'Content-ID: <html-root>',
      '',
      '<div>Your verification code is <strong>728491</strong></div>',
      '--dev-mime-2',
      'Content-Type: image/png',
      'Content-ID: <logo>',
      '',
      'fakeimage',
      '--dev-mime-2--',
    ].join('\r\n');

    const { body } = await req(app, server, 'POST', `/dev/email/${inbox.inbox_id}`, {
      raw_mime: rawMime
    });
    assert.equal(body.code, '728491');
  });
});

describe('Lease Policy', () => {
  let server, app, db;

  before(async () => {
    db = createDb(':memory:');
    ({ app } = createApp({
      db,
      config: {
        domain: 'test.com',
        ttlHours: 1,
        gracePeriodHours: 24,
        devRoutesEnabled: true
      }
    }));
    await new Promise(resolve => {
      server = app.listen(0, resolve);
    });
  });

  after(() => server.close());

  test('grace inbox keeps alias continuity but suspends retrieval', async () => {
    const now = Math.floor(Date.now() / 1000);
    const inbox = InboxModel.createInbox(db, {
      id: 'grace-inbox',
      alias: 'gracealias',
      retrievalToken: 'grace-token',
      email: 'gracealias@test.com',
      invoice: 'lnbc100n1_mock',
      paymentHash: 'gracehash',
      expiresAt: now - 60
    });
    db.prepare("UPDATE inboxes SET paid = 1, status = 'active' WHERE id = ?").run(inbox.id);

    const { status, body } = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.id}/status`);
    assert.equal(status, 200);
    assert.equal(body.status, 'grace');
    assert.equal(body.alias, 'gracealias');

    const codesRes = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.id}/codes`);
    assert.equal(codesRes.status, 402);
    assert.equal(codesRes.body.status, 'grace');
  });

  test('archived inbox is no longer accessible and cannot be renewed', async () => {
    const { body: inbox } = await req(app, server, 'POST', '/api/v1/inboxes');
    await req(app, server, 'POST', `/api/v1/inboxes/${inbox.inbox_id}/archive`);

    const statusRes = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.status, 'archived');

    const codesRes = await req(app, server, 'GET', `/api/v1/inboxes/${inbox.inbox_id}/codes`);
    assert.equal(codesRes.status, 410);

    const renewRes = await req(app, server, 'POST', `/api/v1/inboxes/${inbox.inbox_id}/renew`);
    assert.equal(renewRes.status, 409);
  });
});

describe('Client Token Provisioning', () => {
  let server, app, db;

  before(async () => {
    db = createDb(':memory:');
    ({ app } = createApp({
      db,
      config: {
        domain: 'test.com',
        ttlHours: 24,
        gracePeriodHours: 24,
        clientAuthRequired: true,
        clientTokenPriceSats: 7,
        lightningWebhookSecret: 'lightning-secret',
        devRoutesEnabled: true
      }
    }));
    await new Promise(resolve => {
      server = app.listen(0, resolve);
    });
  });

  after(() => server.close());

  test('POST /api/v1/inboxes requires bearer auth when client auth is enabled', async () => {
    const { status, body } = await req(app, server, 'POST', '/api/v1/inboxes');
    assert.equal(status, 401);
    assert.equal(body.error, 'Unauthorized');
  });

  test('request → pay webhook → activate mints a one-time client bearer token', async () => {
    const requested = await req(app, server, 'POST', '/api/v1/client-tokens/request', {
      label: 'automation-harness',
      rate_limit_tier: 'starter'
    });
    assert.equal(requested.status, 201);
    assert.equal(requested.body.status, 'awaiting_payment');
    assert.equal(requested.body.amount_sats, 7);
    assert.ok(requested.body.request_id);
    assert.ok(requested.body.invoice);
    assert.ok(requested.body.payment_hash);
    assert.equal(requested.body.rate_limit_tier, 'default');

    const port = server.address().port;
    const webhookRes = await fetch(`http://localhost:${port}/webhook/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': 'lightning-secret'
      },
      body: JSON.stringify({ payment_hash: requested.body.payment_hash })
    });
    const webhookBody = await webhookRes.json();
    assert.equal(webhookRes.status, 200);
    assert.equal(webhookBody.kind, 'client_token');
    assert.equal(webhookBody.request_id, requested.body.request_id);

    const activated = await req(app, server, 'POST', '/api/v1/client-tokens/activate', {
      request_id: requested.body.request_id
    });
    assert.equal(activated.status, 200);
    assert.equal(activated.body.status, 'active');
    assert.equal(activated.body.label, 'automation-harness');
    assert.equal(activated.body.rate_limit_tier, 'default');
    assert.ok(activated.body.token.startsWith('lit_'));

    const secondActivate = await req(app, server, 'POST', '/api/v1/client-tokens/activate', {
      request_id: requested.body.request_id
    });
    assert.equal(secondActivate.status, 409);
  });

  test('issued client bearer token can create inboxes while retrieval token routes remain bearer-free', async () => {
    const requested = await req(app, server, 'POST', '/api/v1/client-tokens/request', {
      label: 'create-mailboxes'
    });
    const port = server.address().port;
    await fetch(`http://localhost:${port}/webhook/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': 'lightning-secret'
      },
      body: JSON.stringify({ payment_hash: requested.body.payment_hash })
    });
    const activated = await req(app, server, 'POST', '/api/v1/client-tokens/activate', {
      request_id: requested.body.request_id
    });
    const bearer = `Bearer ${activated.body.token}`;

    const created = await req(app, server, 'POST', '/api/v1/inboxes', null, {
      Authorization: bearer
    });
    assert.equal(created.status, 201);
    assert.ok(created.body.retrieval_token);

    const tokenStatus = await req(app, server, 'GET', `/api/v1/inboxes/token/${created.body.retrieval_token}/status`);
    assert.equal(tokenStatus.status, 200);
    assert.equal(tokenStatus.body.inbox_id, created.body.inbox_id);

    const idStatus = await req(app, server, 'GET', `/api/v1/inboxes/${created.body.inbox_id}/status`);
    assert.equal(idStatus.status, 401);
  });

  test('client tokens cannot access another client token inbox by id', async () => {
    const port = server.address().port;

    async function mintBearer(label) {
      const requested = await req(app, server, 'POST', '/api/v1/client-tokens/request', { label });
      await fetch(`http://localhost:${port}/webhook/lightning`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': 'lightning-secret'
        },
        body: JSON.stringify({ payment_hash: requested.body.payment_hash })
      });
      const activated = await req(app, server, 'POST', '/api/v1/client-tokens/activate', {
        request_id: requested.body.request_id
      });
      return `Bearer ${activated.body.token}`;
    }

    const ownerBearer = await mintBearer('owner');
    const otherBearer = await mintBearer('other');

    const created = await req(app, server, 'POST', '/api/v1/inboxes', null, {
      Authorization: ownerBearer
    });
    assert.equal(created.status, 201);

    const ownerStatus = await req(app, server, 'GET', `/api/v1/inboxes/${created.body.inbox_id}/status`, null, {
      Authorization: ownerBearer
    });
    assert.equal(ownerStatus.status, 200);

    const otherStatus = await req(app, server, 'GET', `/api/v1/inboxes/${created.body.inbox_id}/status`, null, {
      Authorization: otherBearer
    });
    assert.equal(otherStatus.status, 404);

    const tokenStatus = await req(app, server, 'GET', `/api/v1/inboxes/token/${created.body.retrieval_token}/status`);
    assert.equal(tokenStatus.status, 200);
    assert.equal(tokenStatus.body.inbox_id, created.body.inbox_id);
  });

  test('persistent inbox can sleep, renew by ownership token, and release', async () => {
    const port = server.address().port;

    async function mintBearer(label) {
      const requested = await req(app, server, 'POST', '/api/v1/client-tokens/request', { label });
      await fetch(`http://localhost:${port}/webhook/lightning`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': 'lightning-secret'
        },
        body: JSON.stringify({ payment_hash: requested.body.payment_hash })
      });
      const activated = await req(app, server, 'POST', '/api/v1/client-tokens/activate', {
        request_id: requested.body.request_id
      });
      return `Bearer ${activated.body.token}`;
    }

    const bearer = await mintBearer('persistent-owner');
    const created = await req(app, server, 'POST', '/api/v1/inboxes', {
      mode: 'persistent'
    }, {
      Authorization: bearer
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.mode, 'persistent');
    assert.ok(created.body.ownership_token);

    await fetch(`http://localhost:${port}/webhook/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': 'lightning-secret'
      },
      body: JSON.stringify({ payment_hash: created.body.payment_hash })
    });

    db.prepare(`
      UPDATE inboxes
      SET paid = 1, status = 'active', expires_at = ?, lease_expires_at = ?
      WHERE id = ?
    `).run(Math.floor(Date.now() / 1000) - 3600, Math.floor(Date.now() / 1000) - 3600, created.body.inbox_id);
    InboxModel.addMessage(db, {
      inboxId: created.body.inbox_id,
      from: 'verify@example.com',
      subject: 'Old code',
      code: '123456',
      extractMethod: 'regex:test',
      confidence: 0.9,
      discarded: false
    });

    InboxModel.deleteExpired(db);

    const ownershipStatus = await req(app, server, 'GET', `/api/v1/inboxes/ownership/${created.body.ownership_token}`);
    assert.equal(ownershipStatus.status, 200);
    assert.equal(ownershipStatus.body.status, 'sleeping');

    const codesWhileSleeping = await req(app, server, 'GET', `/api/v1/inboxes/token/${created.body.retrieval_token}/codes`);
    assert.equal(codesWhileSleeping.status, 402);
    assert.equal(codesWhileSleeping.body.status, 'sleeping');

    const messagesAfterSleep = InboxModel.getMessages(db, created.body.inbox_id);
    assert.equal(messagesAfterSleep.length, 0);

    const renewed = await req(app, server, 'POST', '/api/v1/inboxes/renew-by-token', {
      ownership_token: created.body.ownership_token
    });
    assert.equal(renewed.status, 200);
    assert.equal(renewed.body.mode, 'persistent');
    assert.equal(renewed.body.alias, created.body.alias);
    assert.equal(renewed.body.retrieval_token, undefined);
    assert.ok(InboxModel.getInboxByRetrievalToken(db, created.body.retrieval_token));

    const released = await req(app, server, 'POST', `/api/v1/inboxes/ownership/${created.body.ownership_token}/release`);
    assert.equal(released.status, 200);
    assert.equal(released.body.ok, true);

    const afterRelease = await req(app, server, 'GET', `/api/v1/inboxes/ownership/${created.body.ownership_token}`);
    assert.equal(afterRelease.status, 404);
  });
});

describe('Production Config', () => {
  test('createApp fails closed in production when webhook secrets are missing', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.throws(
        () => createApp({
          db: createDb(':memory:'),
          config: {
            domain: 'test.com',
            ttlHours: 24,
            gracePeriodHours: 24,
            lightningWebhookSecret: 'lightning-secret'
          }
        }),
        /Missing required production webhook secrets: EMAIL_WEBHOOK_SECRET, INTERNAL_INGEST_SECRET/
      );
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  test('dev routes stay disabled unless explicitly enabled outside production', async () => {
    const db = createDb(':memory:');
    const { app } = createApp({
      db,
      config: {
        domain: 'test.com',
        ttlHours: 24,
        gracePeriodHours: 24
      }
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const { status } = await req(app, server, 'GET', '/dev/inboxes');
      assert.equal(status, 404);
    } finally {
      server.close();
    }
  });

  test('dev routes can be enabled in non-production environments', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    const db = createDb(':memory:');
    const { app } = createApp({
      db,
      config: {
        domain: 'test.com',
        ttlHours: 24,
        gracePeriodHours: 24,
        devRoutesEnabled: true
      }
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const { status } = await req(app, server, 'GET', '/dev/inboxes');
      assert.equal(status, 200);
    } finally {
      server.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });
});
