/**
 * Lightning service — invoice creation and payment checking.
 * 
 * Real: set LNBITS_URL + LNBITS_INVOICE_KEY env vars.
 * Mock: works out of the box for dev/testing.
 */

const SATS_PRICE = parseInt(process.env.INBOX_PRICE_SATS || '100');

async function createInvoice({ inboxId, webhookUrl, lnbitsUrl, lnbitsKey }) {
  if (lnbitsUrl && lnbitsKey) {
    return createLnbitsInvoice({ inboxId, webhookUrl, lnbitsUrl, lnbitsKey });
  }
  return createMockInvoice(inboxId);
}

async function createLnbitsInvoice({ inboxId, webhookUrl, lnbitsUrl, lnbitsKey }) {
  const res = await fetch(`${lnbitsUrl}/api/v1/payments`, {
    method: 'POST',
    headers: {
      'X-Api-Key': lnbitsKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      out: false,
      amount: SATS_PRICE,
      memo: `Llamatrust inbox: ${inboxId}`,
      webhook: webhookUrl ? `${webhookUrl}/webhook/lightning` : undefined,
      expiry: 3600
    })
  });
  if (!res.ok) throw new Error(`LNbits error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return {
    invoice: data.payment_request,
    paymentHash: data.payment_hash,
    amountSats: SATS_PRICE,
    mock: false
  };
}

async function createMockInvoice(inboxId) {
  const hash = Array.from({ length: 64 }, () =>
    Math.floor(Math.random() * 16).toString(16)
  ).join('');
  return {
    invoice: `lnbc${SATS_PRICE}n1_mock_${inboxId.slice(0, 8)}_${hash.slice(0, 12)}`,
    paymentHash: hash,
    amountSats: SATS_PRICE,
    mock: true
  };
}

async function checkPayment({ paymentHash, lnbitsUrl, lnbitsKey }) {
  if (!lnbitsUrl || !lnbitsKey) return false; // mock: always unpaid (use dev route)
  const res = await fetch(`${lnbitsUrl}/api/v1/payments/${paymentHash}`, {
    headers: { 'X-Api-Key': lnbitsKey }
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.paid === true;
}

module.exports = { createInvoice, checkPayment, SATS_PRICE };
