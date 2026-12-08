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
const { securityHeaders, rateLimit, errorHandler } = require('./middleware/security');
const { OpenClawLLMClient } = require('./services/openclawLLM');

const MOCK_PAYMENT_NOTICE = `
## Preview Notice: Lightning Payments Are Mocked

This server is in preview and Lightning payments are currently mocked. Invoices returned
by the API are placeholders (payment_mode "mock", invoice strings containing "_mock_") and
cannot be paid with a Lightning wallet. Real Lightning invoices will be enabled later; this
notice disappears automatically when they are.

Getting a working inbox today: there is no self-service activation path. Mock invoices are
settled only by the operator, so ask for preview access by opening an issue at
https://github.com/dyKiU/llamatrust-lightning-inbox/issues. Everything else documented
below (auth headers, retrieval, claims, rotation, archive) works as described.
`;

const MOCK_PAYMENT_STEP_NOTE = 'Preview: invoices are currently mocked and cannot be paid; see the Preview Notice above.';

function paymentMode(config) {
  return config.lnbitsUrl && config.lnbitsKey ? 'lightning' : 'mock';
}

function renderLlmsTemplate(config) {
  const template = fs.readFileSync(path.join(__dirname, '../public/llms.txt'), 'utf8');
  const mock = paymentMode(config) === 'mock';
  const values = {
    INBOX_DOMAIN: config.domain,
    BASE_URL: `https://${config.domain}`,
    INBOX_TTL_HOURS: String(config.ttlHours),
    INBOX_PRICE_SATS: String(config.inboxPriceSats),
    CLIENT_TOKEN_PRICE_SATS: String(config.clientTokenPriceSats),
    CLIENT_TOKEN_TTL_DAYS: String(config.clientTokenTtlDays),
    PAYMENT_NOTICE: mock ? MOCK_PAYMENT_NOTICE.trim() : '',
    PAYMENT_STEP_NOTE: mock ? MOCK_PAYMENT_STEP_NOTE : ''
  };
  return template
    // Placeholders on their own line vanish entirely (with the newline) when empty.
    .replace(/^\{\{([A-Z_]+)\}\}\n/gm, (line, key) => (key in values ? (values[key] ? `\n${values[key]}\n\n` : '') : line))
    .replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (key in values ? values[key] : match))
    .replace(/\n{3,}/g, '\n\n');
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
  const secrets = [config.lightningWebhookSecret, config.emailWebhookSecret, config.internalIngestSecret, config.apiKey].filter(Boolean);
  if (secrets.some(secret => typeof secret !== 'string' || secret.length < 32 || /replace|change-me|YOUR_/i.test(secret))) {
    throw new Error('Configure strong production secrets (at least 32 characters; no example values)');
  }
}

function createApp(options = {}) {
  const config = {
    domain: process.env.INBOX_DOMAIN || 'inbox.example.test',
    ttlHours: parseInt(process.env.INBOX_TTL_HOURS || '2'), // default 2h for 2FA use case
    inboxPriceSats: parseInt(process.env.INBOX_PRICE_SATS || '100', 10),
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
    allowLegacyTokenUrls: process.env.ALLOW_LEGACY_TOKEN_URLS === '1' || (process.env.NODE_ENV !== 'production' && process.env.ALLOW_LEGACY_TOKEN_URLS !== '0'),
    apiRateLimit: 600,
    llmExtractionEnabled: process.env.LLM_EXTRACTION_ENABLED === '1',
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
  const llmClient = config.llmExtractionEnabled && config.openclawApiUrl
    ? new OpenClawLLMClient({ url: config.openclawApiUrl, apiKey: config.openclawApiKey })
    : null;

  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', 'loopback');
  app.use(securityHeaders);
  app.use('/api', rateLimit({ limit: config.apiRateLimit }));
  app.use('/api/v1/client-tokens/request', rateLimit({ limit: 30 }));
  app.use('/webhook', express.json({ limit: '512kb' }));
  app.use(express.json({ limit: '64kb' }));

  // Purge on startup and at least once per minute while the process is healthy.
  if (!options.db) { // skip in test (in-memory db provided directly)
    deleteExpired(db);
    const cleanup = setInterval(() => {
      const n = deleteExpired(db);
      if (n > 0) console.log(`ttl_cleanup affected=${n}`);
    }, 60 * 1000);
    cleanup.unref();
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
    console.log('dev_routes_enabled');
  }

  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(errorHandler);
  return { app, db };
}

module.exports = { createApp, validateProductionConfig, renderLlmsTemplate, paymentMode };
