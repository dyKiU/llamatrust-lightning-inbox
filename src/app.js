const express = require('express');
const fs = require('fs');
const path = require('path');
const { createDb } = require('./models/db');
const { deleteExpired } = require('./models/inbox');
const inboxesRouter = require('./routes/inboxes');
const clientTokensRouter = require('./routes/clientTokens');
const webhooksRouter = require('./routes/webhooks');
const devRouter = require('./routes/dev');
const { requireClientAuth } = require('./middleware/auth');
const { OpenClawLLMClient } = require('./services/openclawLLM');

function renderLlmsTemplate(config) {
  const template = fs.readFileSync(path.join(__dirname, '../public/llms.txt'), 'utf8');
  return template
    .replaceAll('{{INBOX_DOMAIN}}', config.domain)
    .replaceAll('{{BASE_URL}}', `https://${config.domain}`);
}

function validateProductionConfig(config) {
  if (process.env.NODE_ENV !== 'production') return;

  const missingSecrets = [];
  if (!config.lightningWebhookSecret) missingSecrets.push('LIGHTNING_WEBHOOK_SECRET');
  if (!config.emailWebhookSecret) missingSecrets.push('EMAIL_WEBHOOK_SECRET');
  if (!config.internalIngestSecret) missingSecrets.push('INTERNAL_INGEST_SECRET');

  if (missingSecrets.length > 0) {
    throw new Error(`Missing required production webhook secrets: ${missingSecrets.join(', ')}`);
  }
}

function createApp(options = {}) {
  const config = {
    domain: process.env.INBOX_DOMAIN || 'inbox.example.test',
    ttlHours: parseInt(process.env.INBOX_TTL_HOURS || '2'), // default 2h for 2FA use case
    lnbitsUrl: process.env.LNBITS_URL || null,
    lnbitsKey: process.env.LNBITS_INVOICE_KEY || null,
    webhookUrl: process.env.WEBHOOK_URL || null,
    apiKey: process.env.INBOX_API_KEY || null,
    openclawApiUrl: process.env.OPENCLAW_API_URL || null,
    openclawApiKey: process.env.OPENCLAW_API_KEY || null,
    claimTtlSeconds: parseInt(process.env.INBOX_CLAIM_TTL_SECONDS || '120', 10),
    gracePeriodHours: parseInt(process.env.INBOX_GRACE_PERIOD_HOURS || '24', 10),
    lightningWebhookSecret: process.env.LIGHTNING_WEBHOOK_SECRET || null,
    emailWebhookSecret: process.env.EMAIL_WEBHOOK_SECRET || null,
    internalIngestSecret: process.env.INTERNAL_INGEST_SECRET || null,
    clientTokenPriceSats: parseInt(process.env.CLIENT_TOKEN_PRICE_SATS || '5', 10),
    clientTokenTtlDays: parseInt(process.env.CLIENT_TOKEN_TTL_DAYS || '30', 10),
    clientAuthRequired: process.env.CLIENT_TOKEN_AUTH_ENABLED === '1' || process.env.NODE_ENV === 'production',
    devRoutesEnabled: process.env.DEV_ROUTES_ENABLED === '1',
    ...options.config
  };

  validateProductionConfig(config);

  const db = options.db || createDb(options.dbPath);
  const clientAuthMiddleware = requireClientAuth({
    apiKey: config.apiKey,
    db,
    enabled: config.clientAuthRequired
  });

  // LLM client for fallback extraction (disabled if no URL configured)
  const llmClient = config.openclawApiUrl
    ? new OpenClawLLMClient({ url: config.openclawApiUrl, apiKey: config.openclawApiKey })
    : null;

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // TTL cleanup — runs every 15 minutes
  if (!options.db) { // skip in test (in-memory db provided directly)
    setInterval(() => {
      const n = deleteExpired(db);
      if (n > 0) console.log(`🧹 TTL cleanup: removed ${n} expired inbox(es)`);
    }, 15 * 60 * 1000);
  }

  // Root — serve llms.txt as plain text for agent/human discovery
  app.get('/', (req, res) => {
    res.type('text/plain; charset=utf-8').send(renderLlmsTemplate(config));
  });

  app.get('/llms.txt', (req, res) => {
    res.type('text/plain; charset=utf-8').send(renderLlmsTemplate(config));
  });

  // Static files (public/)
  app.use(express.static(path.join(__dirname, '../public')));

  // Health check (public)
  app.get('/health', (req, res) => res.json({ ok: true, domain: config.domain }));

  // API routes
  app.use('/api/v1/client-tokens', clientTokensRouter.createRouter({ db, config }));
  app.use('/api/v1/inboxes', inboxesRouter.createRouter({ db, config, requireClientAuth: clientAuthMiddleware }));

  // Webhooks (public — called by LNbits/Mailgun, secured by signature or IP in prod)
  app.use('/webhook', webhooksRouter.createRouter({ db, llmClient, config }));

  // Dev routes (not in production)
  if (config.devRoutesEnabled && process.env.NODE_ENV !== 'production') {
    app.use('/dev', devRouter.createRouter({ db }));
    console.log('🔧 Dev routes enabled: /dev/pay, /dev/email, /dev/inboxes');
  }

  return { app, db };
}

module.exports = { createApp, validateProductionConfig, renderLlmsTemplate };
