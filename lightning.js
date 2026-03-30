/**
 * Lightning invoice module
 * 
 * Production: swap mock functions for real LNbits / BTCPay Server calls.
 * LNbits REST: POST /api/v1/payments  { out: false, amount: sats, memo }
 * BTCPay: POST /api/v1/stores/{storeId}/invoices
 */

const LNBITS_URL = process.env.LNBITS_URL || null;
const LNBITS_KEY = process.env.LNBITS_INVOICE_KEY || null;
const SATS_PRICE = parseInt(process.env.INBOX_PRICE_SATS || '100');

async function createInvoice(inboxId) {
  if (LNBITS_URL && LNBITS_KEY) {
    // Real LNbits integration
    const res = await fetch(`${LNBITS_URL}/api/v1/payments`, {
      method: 'POST',
      headers: {
        'X-Api-Key': LNBITS_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        out: false,
        amount: SATS_PRICE,
        memo: `Llamatrust inbox: ${inboxId}`,
        webhook: process.env.WEBHOOK_URL ? `${process.env.WEBHOOK_URL}/webhook/lightning` : undefined,
        expiry: 3600
      })
    });
    const data = await res.json();
    return {
      invoice: data.payment_request,
      payment_hash: data.payment_hash,
      amount_sats: SATS_PRICE
    };
  }

  // Mock invoice for development/demo
  const mockHash = Array.from({length: 64}, () => Math.floor(Math.random() * 16).toString(16)).join('');
  const mockInvoice = `lnbc${SATS_PRICE}n1pjdev_${inboxId.slice(0,8)}...MOCK_INVOICE`;
  
  return {
    invoice: mockInvoice,
    payment_hash: mockHash,
    amount_sats: SATS_PRICE,
    _mock: true,
    _note: 'Set LNBITS_URL + LNBITS_INVOICE_KEY env vars for real Lightning invoices'
  };
}

async function checkPayment(paymentHash) {
  if (LNBITS_URL && LNBITS_KEY) {
    const res = await fetch(`${LNBITS_URL}/api/v1/payments/${paymentHash}`, {
      headers: { 'X-Api-Key': LNBITS_KEY }
    });
    const data = await res.json();
    return data.paid === true;
  }
  // Mock: never auto-pays (use /dev/pay endpoint to simulate)
  return false;
}

module.exports = { createInvoice, checkPayment, SATS_PRICE };
