#!/usr/bin/env node
const { createApp } = require('./src/app');

const PORT = process.env.PORT || 3456;
const { app } = createApp();

app.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  const { INBOX_DOMAIN: domain = 'inbox.example.test', INBOX_PRICE_SATS: sats = '100', LNBITS_URL: ln } = process.env;
  console.log(`
🦞 Llamatrust Lightning Inbox
   Port:      ${PORT}
   Domain:    @${domain}
   Price:     ${sats} sats
   Lightning: ${ln || 'MOCK (set LNBITS_URL for real)'}
   Mode:      ${process.env.NODE_ENV || 'development'}
  `);
});
