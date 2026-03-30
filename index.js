const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('./db');
const { createInvoice, checkPayment, SATS_PRICE } = require('./lightning');

const app = express();
app.use(express.json());

const DOMAIN = process.env.INBOX_DOMAIN || 'inbox.llamatrust.ai';
const INBOX_TTL_HOURS = parseInt(process.env.INBOX_TTL_HOURS || '24');
const PORT = process.env.PORT || 3456;

// ─── Middleware ───────────────────────────────────────────────

function requirePaidInbox(req, res, next) {
  const inbox = db.prepare('SELECT * FROM inboxes WHERE id = ?').get(req.params.id);
  if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
  if (!inbox.paid) return res.status(402).json({ error: 'Payment required', invoice: inbox.invoice });
  if (inbox.expires_at < Math.floor(Date.now() / 1000)) {
    return res.status(410).json({ error: 'Inbox expired' });
  }
  req.inbox = inbox;
  next();
}

// ─── Routes ──────────────────────────────────────────────────

/**
 * POST /api/v1/inboxes
 * Create a new disposable inbox. Returns Lightning invoice to activate.
 */
app.post('/api/v1/inboxes', async (req, res) => {
  try {
    const id = uuidv4();
    const email = `${id.slice(0, 8)}@${DOMAIN}`;
    const expiresAt = Math.floor(Date.now() / 1000) + (INBOX_TTL_HOURS * 3600);

    const { invoice, payment_hash, amount_sats, _mock, _note } = await createInvoice(id);

    db.prepare(`
      INSERT INTO inboxes (id, email, invoice, payment_hash, paid, expires_at)
      VALUES (?, ?, ?, ?, 0, ?)
    `).run(id, email, invoice, payment_hash, expiresAt);

    res.status(201).json({
      inbox_id: id,
      email,
      invoice,
      payment_hash,
      amount_sats,
      expires_in_hours: INBOX_TTL_HOURS,
      status: 'awaiting_payment',
      ...(_mock ? { _dev: { mock: true, note: _note } } : {})
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create inbox' });
  }
});

/**
 * GET /api/v1/inboxes/:id
 * Check inbox status and messages.
 */
app.get('/api/v1/inboxes/:id', requirePaidInbox, (req, res) => {
  const messages = db.prepare(`
    SELECT id, from_address, subject, body, received_at
    FROM messages WHERE inbox_id = ?
    ORDER BY received_at DESC
  `).all(req.params.id);

  res.json({
    inbox_id: req.inbox.id,
    email: req.inbox.email,
    paid: true,
    expires_at: req.inbox.expires_at,
    expires_in_seconds: req.inbox.expires_at - Math.floor(Date.now() / 1000),
    message_count: messages.length,
    messages
  });
});

/**
 * GET /api/v1/inboxes/:id/status
 * Check payment status (poll this after showing invoice).
 */
app.get('/api/v1/inboxes/:id/status', async (req, res) => {
  const inbox = db.prepare('SELECT * FROM inboxes WHERE id = ?').get(req.params.id);
  if (!inbox) return res.status(404).json({ error: 'Inbox not found' });

  // If not paid yet, check with Lightning node
  if (!inbox.paid) {
    const paid = await checkPayment(inbox.payment_hash);
    if (paid) {
      db.prepare('UPDATE inboxes SET paid = 1 WHERE id = ?').run(inbox.id);
      return res.json({ paid: true, email: inbox.email, inbox_id: inbox.id });
    }
  }

  res.json({
    paid: !!inbox.paid,
    email: inbox.paid ? inbox.email : null,
    inbox_id: inbox.id,
    invoice: inbox.paid ? null : inbox.invoice
  });
});

/**
 * POST /webhook/lightning
 * LNbits webhook — called when invoice is paid.
 */
app.post('/webhook/lightning', (req, res) => {
  const { payment_hash } = req.body;
  if (!payment_hash) return res.status(400).json({ error: 'Missing payment_hash' });

  const result = db.prepare('UPDATE inboxes SET paid = 1 WHERE payment_hash = ?').run(payment_hash);
  if (result.changes === 0) return res.status(404).json({ error: 'Invoice not found' });

  const inbox = db.prepare('SELECT * FROM inboxes WHERE payment_hash = ?').get(payment_hash);
  console.log(`✅ Payment received — inbox activated: ${inbox.email}`);
  res.json({ ok: true, email: inbox.email });
});

/**
 * POST /webhook/email
 * Inbound email webhook (Mailgun, Postmark, etc.)
 * Mailgun posts to this when email arrives at @inbox.llamatrust.ai
 */
app.post('/webhook/email', express.urlencoded({ extended: true }), (req, res) => {
  const recipient = req.body.recipient || req.body.To || '';
  const from = req.body.sender || req.body.From || '';
  const subject = req.body.subject || req.body.Subject || '(no subject)';
  const body = req.body['body-plain'] || req.body['stripped-text'] || req.body.TextBody || '';

  // Extract inbox UUID from email address
  const match = recipient.match(/^([a-f0-9-]{8})/i);
  if (!match) return res.status(200).send('ok'); // ignore unknown addresses

  const inboxPrefix = match[1];
  const inbox = db.prepare('SELECT * FROM inboxes WHERE email LIKE ?').get(`${inboxPrefix}%`);

  if (!inbox || !inbox.paid) return res.status(200).send('ok'); // silently drop

  db.prepare(`
    INSERT INTO messages (inbox_id, from_address, subject, body)
    VALUES (?, ?, ?, ?)
  `).run(inbox.id, from, subject, body);

  console.log(`📧 Message received → ${inbox.email} from ${from}: "${subject}"`);
  res.status(200).send('ok');
});

// ─── Dev/demo endpoints ───────────────────────────────────────

if (process.env.NODE_ENV !== 'production') {
  /**
   * POST /dev/pay/:id — simulate Lightning payment in dev
   */
  app.post('/dev/pay/:id', (req, res) => {
    const inbox = db.prepare('SELECT * FROM inboxes WHERE id = ?').get(req.params.id);
    if (!inbox) return res.status(404).json({ error: 'Inbox not found' });
    db.prepare('UPDATE inboxes SET paid = 1 WHERE id = ?').run(req.params.id);
    console.log(`🔧 DEV: Simulated payment for ${inbox.email}`);
    res.json({ ok: true, email: inbox.email, message: 'Payment simulated (dev mode)' });
  });

  /**
   * POST /dev/email/:id — simulate inbound email in dev
   */
  app.post('/dev/email/:id', (req, res) => {
    const inbox = db.prepare('SELECT * FROM inboxes WHERE id = ?').get(req.params.id);
    if (!inbox || !inbox.paid) return res.status(402).json({ error: 'Inbox not paid' });
    
    const { from = 'test@example.com', subject = 'Test email', body = 'Hello from dev!' } = req.body;
    db.prepare(`
      INSERT INTO messages (inbox_id, from_address, subject, body)
      VALUES (?, ?, ?, ?)
    `).run(req.params.id, from, subject, body);

    console.log(`🔧 DEV: Simulated email → ${inbox.email}`);
    res.json({ ok: true, message: 'Email simulated' });
  });

  app.get('/dev/inboxes', (req, res) => {
    const inboxes = db.prepare('SELECT * FROM inboxes ORDER BY created_at DESC LIMIT 20').all();
    res.json(inboxes);
  });
}

// ─── Boot ─────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`
🦞 Llamatrust Lightning Inbox — prototype
   Port:       ${PORT}
   Domain:     @${DOMAIN}
   Price:      ${SATS_PRICE} sats per inbox
   TTL:        ${INBOX_TTL_HOURS}h
   Mode:       ${process.env.NODE_ENV || 'development'}
   Lightning:  ${process.env.LNBITS_URL ? process.env.LNBITS_URL : 'MOCK (set LNBITS_URL for real)'}
  `);
});
