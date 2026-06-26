#!/usr/bin/env node
/**
 * Lightning Smoke Tests
 * 
 * Tests real Lightning invoice creation + payment confirmation against testnet.
 * Uses legend.lnbits.com (public testnet) unless LNBITS_URL is set in env.
 * 
 * Usage:
 *   node smoke/lightning.smoke.js                        # testnet (auto-funded)
 *   LNBITS_URL=https://... LNBITS_INVOICE_KEY=... node smoke/lightning.smoke.js
 * 
 * What it tests:
 *   1. Create a testnet wallet (or use provided key)
 *   2. Create a Lightning invoice via /api/v1/inboxes
 *   3. Decode + validate the invoice
 *   4. Fund the invoice (testnet faucet pay or internal transfer)
 *   5. Poll /status until paid
 *   6. Verify inbox is activated
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

const BASE_URL = `http://localhost:${process.env.PORT || 3456}`;
const API_KEY = process.env.INBOX_API_KEY;
const LIGHTNING_WEBHOOK_SECRET = process.env.LIGHTNING_WEBHOOK_SECRET || null;
const EMAIL_WEBHOOK_SECRET = process.env.EMAIL_WEBHOOK_SECRET || null;
const LNBITS_URL = process.env.SMOKE_LNBITS_URL || 'https://legend.lnbits.com';

// ─── Helpers ─────────────────────────────────────────────────────────────────

let passed = 0, failed = 0;

async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try {
    await fn();
    console.log('✅');
    passed++;
  } catch (err) {
    console.log(`❌  ${err.message}`);
    failed++;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

async function api(method, path, body) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function lnbitsGet(path, key) {
  const res = await fetch(`${LNBITS_URL}${path}`, {
    headers: { 'X-Api-Key': key }
  });
  return res.json();
}

async function lnbitsPost(path, key, body) {
  const res = await fetch(`${LNBITS_URL}${path}`, {
    method: 'POST',
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── Create testnet wallet via LNbits ────────────────────────────────────────

async function getTestnetWallet() {
  // Use provided key if available
  if (process.env.SMOKE_LNBITS_INVOICE_KEY && process.env.SMOKE_LNBITS_ADMIN_KEY) {
    return {
      invoiceKey: process.env.SMOKE_LNBITS_INVOICE_KEY,
      adminKey: process.env.SMOKE_LNBITS_ADMIN_KEY
    };
  }

  // Create a fresh testnet wallet
  console.log('\n  📡 Creating testnet wallet on', LNBITS_URL, '...');
  const res = await fetch(`${LNBITS_URL}/api/v1/account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `smoke-${Date.now()}` })
  });
  if (!res.ok) throw new Error(`Failed to create testnet wallet: ${res.status}`);
  const data = await res.json();

  // Get wallet keys
  const wallets = await lnbitsGet('/api/v1/wallet', data.wallets[0].adminkey);
  return {
    invoiceKey: data.wallets[0].inkey,
    adminKey: data.wallets[0].adminkey,
    walletId: data.wallets[0].id
  };
}

// ─── Smoke tests ─────────────────────────────────────────────────────────────

async function run() {
  console.log('\n🦞 Lightning Smoke Tests');
  console.log('   Service:', BASE_URL);
  console.log('   LNbits: ', LNBITS_URL);

  // ── 1. Service health ──────────────────────────────────────────────────────
  console.log('\n[1] Service health');
  await test('GET /health returns ok', async () => {
    const r = await fetch(`${BASE_URL}/health`);
    const b = await r.json();
    assert(r.status === 200, `Expected 200, got ${r.status}`);
    assert(b.ok === true, 'Expected ok:true');
  });

  // ── 2. Invoice creation ────────────────────────────────────────────────────
  console.log('\n[2] Invoice creation');
  let inbox;
  await test('POST /api/v1/inboxes returns invoice', async () => {
    const r = await api('POST', '/api/v1/inboxes');
    assert(r.status === 201, `Expected 201, got ${r.status}`);
    assert(r.body.invoice, 'Missing invoice');
    assert(r.body.inbox_id, 'Missing inbox_id');
    assert(r.body.payment_hash, 'Missing payment_hash');
    assert(r.body.amount_sats > 0, 'amount_sats should be > 0');
    inbox = r.body;
  });

  if (!inbox) {
    console.log('\n❌ Cannot continue — inbox creation failed\n');
    process.exit(1);
  }

  await test('Invoice is a valid BOLT11 string (or mock)', async () => {
    const isMock = inbox.invoice.includes('_mock_');
    const isReal = inbox.invoice.startsWith('lnbc') && inbox.invoice.length > 100;
    assert(isMock || isReal,
      `Not a valid invoice: ${inbox.invoice.slice(0, 40)}... (set LNBITS_URL for real invoices)`
    );
    if (isMock) console.log('\n     ⚠️  Mock invoice (no LNBITS_URL set)');
  });

  await test('GET /status returns unpaid before payment', async () => {
    const r = await api('GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
    assert(r.status === 200, `Expected 200, got ${r.status}`);
    assert(r.body.paid === false, 'Should be unpaid');
  });

  // ── 3. Testnet Lightning payment ───────────────────────────────────────────
  const isRealLightning = !inbox.invoice.includes('_mock_');

  if (!isRealLightning) {
    console.log('\n[3] Lightning payment (MOCK mode — firing webhook directly)');
    await test('Simulate payment via Lightning webhook', async () => {
      const r = await fetch(`${BASE_URL}/webhook/lightning`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(LIGHTNING_WEBHOOK_SECRET ? { 'x-webhook-secret': LIGHTNING_WEBHOOK_SECRET } : {})
        },
        body: JSON.stringify({ payment_hash: inbox.payment_hash })
      });
      assert(r.status === 200, `Webhook returned ${r.status}`);
      const b = await r.json();
      assert(b.ok === true, `Webhook error: ${JSON.stringify(b)}`);
    });
  } else {
    console.log('\n[3] Lightning payment (REAL testnet)');
    let wallet;

    await test('Create/load testnet wallet', async () => {
      wallet = await getTestnetWallet();
      assert(wallet.adminKey, 'No admin key');
      assert(wallet.invoiceKey, 'No invoice key');
      console.log(`\n     💳 Wallet ready`);
    });

    await test('Fund wallet via testnet faucet', async () => {
      // LNbits legend has a built-in topup for testnet
      const res = await fetch(`${LNBITS_URL}/api/v1/payments/faucet`, {
        method: 'POST',
        headers: { 'X-Api-Key': wallet.adminKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 1000 }) // 1000 sats
      });
      if (!res.ok) {
        // Faucet might not be available — check balance instead
        const bal = await lnbitsGet('/api/v1/wallet', wallet.adminKey);
        assert((bal.balance || 0) >= inbox.amount_sats * 1000, // msat
          `Insufficient balance: ${bal.balance} msat needed ${inbox.amount_sats * 1000} msat. Fund wallet manually: admin key = ${wallet.adminKey}`
        );
      }
    });

    await test('Pay invoice from testnet wallet', async () => {
      const result = await lnbitsPost('/api/v1/payments', wallet.adminKey, {
        out: true,
        bolt11: inbox.invoice
      });
      assert(!result.detail, `Payment failed: ${result.detail}`);
      assert(result.payment_hash, 'No payment hash in response');
      console.log(`\n     ⚡ Payment sent: ${result.payment_hash.slice(0, 16)}...`);
    });

    await test('Webhook fires and inbox activates (poll 30s)', async () => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const r = await api('GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
        if (r.body.paid) return; // ✅
        await sleep(2000);
      }
      throw new Error('Inbox still unpaid after 30s — check webhook config');
    });
  }

  // ── 4. Post-payment checks ─────────────────────────────────────────────────
  console.log('\n[4] Post-payment');
  await test('GET /status returns paid', async () => {
    const r = await api('GET', `/api/v1/inboxes/${inbox.inbox_id}/status`);
    assert(r.body.paid === true, 'Expected paid:true');
    assert(r.body.email, 'Missing email after payment');
  });

  await test('GET /inbox returns empty codes (no email yet)', async () => {
    const r = await api('GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert(r.status === 200, `Expected 200, got ${r.status}`);
    assert(Array.isArray(r.body.codes), 'Missing codes array');
    assert(r.body.codes.length === 0, 'Expected 0 codes before any email');
  });

  // ── 5. Email → code extraction ─────────────────────────────────────────────
  console.log('\n[5] Code extraction (Mailgun webhook simulation)');
  await test('Inject 2FA email via Mailgun webhook → code extracted', async () => {
    // Simulate exactly what Mailgun sends to /webhook/email
    const params = new URLSearchParams({
      recipient: inbox.email,
      sender: 'security@proton.me',
      subject: 'Your ProtonMail verification code',
      'body-plain': 'Your verification code is: 738291\nExpires in 10 minutes.',
      'body-html': ''
    });
    const r = await fetch(`${BASE_URL}/webhook/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(EMAIL_WEBHOOK_SECRET ? { 'x-webhook-secret': EMAIL_WEBHOOK_SECRET } : {})
      },
      body: params.toString()
    });
    assert(r.status === 200, `Webhook returned ${r.status}`);
    // Give async extraction a moment
    await sleep(500);
  });

  await test('GET /inbox returns code (read-once)', async () => {
    const r = await api('GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert(r.body.codes.length === 1, `Expected 1 code, got ${r.body.codes.length}`);
    assert(r.body.codes[0].code === '738291', `Wrong code: ${r.body.codes[0].code}`);
  });

  await test('Second GET returns empty (read-once enforced)', async () => {
    const r = await api('GET', `/api/v1/inboxes/${inbox.inbox_id}`);
    assert(r.body.codes.length === 0, 'Code should be gone after read');
  });

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log(`\n${'─'.repeat(40)}`);
  console.log(`  ✅ ${passed} passed   ❌ ${failed} failed`);
  if (inbox) console.log(`  📬 Test inbox: ${inbox.email}`);
  console.log();

  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error('\n💥 Smoke test crashed:', err.message);
  process.exit(1);
});
