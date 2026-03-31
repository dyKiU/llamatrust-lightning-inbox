const Database = require('better-sqlite3');
const path = require('path');

function createDb(dbPath = path.join(__dirname, '../../inboxes.db')) {
  const db = new Database(dbPath);

  // Base tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS inboxes (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      alias TEXT UNIQUE,
      retrieval_token TEXT UNIQUE,
      owner_client_token_id TEXT,
      mode TEXT DEFAULT 'ephemeral',
      ownership_token_hash TEXT UNIQUE,
      invoice TEXT,
      payment_hash TEXT,
      paid INTEGER DEFAULT 0,
      status TEXT DEFAULT 'awaiting_payment',
      expires_at INTEGER NOT NULL,
      lease_expires_at INTEGER,
      last_renewed_at INTEGER,
      archived_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inbox_id TEXT NOT NULL,
      from_address TEXT,
      subject TEXT,
      received_at INTEGER DEFAULT (unixepoch()),
      FOREIGN KEY (inbox_id) REFERENCES inboxes(id)
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS client_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT UNIQUE,
      label TEXT,
      invoice TEXT,
      payment_hash TEXT UNIQUE,
      created_at INTEGER DEFAULT (unixepoch()),
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'awaiting_payment',
      rate_limit_tier TEXT DEFAULT 'default',
      last_used_at INTEGER
    );
  `);

  // Migrations — add new columns if they don't exist yet
  const existingCols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
  const existingInboxCols = db.prepare('PRAGMA table_info(inboxes)').all().map(c => c.name);
  const migrations = [
    ['body',           'ALTER TABLE messages ADD COLUMN body TEXT'],           // legacy, keep for compat
    ['code',           'ALTER TABLE messages ADD COLUMN code TEXT'],
    ['extract_method', 'ALTER TABLE messages ADD COLUMN extract_method TEXT'],
    ['confidence',     'ALTER TABLE messages ADD COLUMN confidence REAL'],
    ['code_candidates', 'ALTER TABLE messages ADD COLUMN code_candidates TEXT'],
    ['read_at',        'ALTER TABLE messages ADD COLUMN read_at INTEGER'],
    ['claimed_at',     'ALTER TABLE messages ADD COLUMN claimed_at INTEGER'],
    ['claim_token',    'ALTER TABLE messages ADD COLUMN claim_token TEXT'],
    ['claim_expires_at', 'ALTER TABLE messages ADD COLUMN claim_expires_at INTEGER'],
    ['discarded',      'ALTER TABLE messages ADD COLUMN discarded INTEGER DEFAULT 0'],
    ['discard_reason', 'ALTER TABLE messages ADD COLUMN discard_reason TEXT'],
  ];
  for (const [col, sql] of migrations) {
    if (!existingCols.includes(col)) db.exec(sql);
  }

  const inboxMigrations = [
    ['alias', 'ALTER TABLE inboxes ADD COLUMN alias TEXT'],
    ['retrieval_token', 'ALTER TABLE inboxes ADD COLUMN retrieval_token TEXT'],
    ['owner_client_token_id', 'ALTER TABLE inboxes ADD COLUMN owner_client_token_id TEXT'],
    ['mode', "ALTER TABLE inboxes ADD COLUMN mode TEXT DEFAULT 'ephemeral'"],
    ['ownership_token_hash', 'ALTER TABLE inboxes ADD COLUMN ownership_token_hash TEXT'],
    ['status', "ALTER TABLE inboxes ADD COLUMN status TEXT DEFAULT 'awaiting_payment'"],
    ['lease_expires_at', 'ALTER TABLE inboxes ADD COLUMN lease_expires_at INTEGER'],
    ['last_renewed_at', 'ALTER TABLE inboxes ADD COLUMN last_renewed_at INTEGER'],
    ['archived_at', 'ALTER TABLE inboxes ADD COLUMN archived_at INTEGER'],
  ];
  for (const [col, sql] of inboxMigrations) {
    if (!existingInboxCols.includes(col)) db.exec(sql);
  }

  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inboxes_alias ON inboxes(alias)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inboxes_retrieval_token ON inboxes(retrieval_token)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inboxes_payment_hash ON inboxes(payment_hash)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inboxes_ownership_token_hash ON inboxes(ownership_token_hash)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_claim_token ON messages(claim_token)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_kind ON webhook_deliveries(kind)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_client_tokens_token_hash ON client_tokens(token_hash)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_client_tokens_payment_hash ON client_tokens(payment_hash)');
  db.exec(`
    UPDATE inboxes
    SET alias = lower(substr(email, 1, instr(email, '@') - 1))
    WHERE alias IS NULL AND instr(email, '@') > 0
  `);
  db.exec(`
    UPDATE inboxes
    SET lease_expires_at = expires_at
    WHERE lease_expires_at IS NULL
  `);
  db.exec(`
    UPDATE inboxes
    SET mode = 'ephemeral'
    WHERE mode IS NULL OR mode = ''
  `);
  db.exec(`
    UPDATE inboxes
    SET last_renewed_at = COALESCE(lease_expires_at, expires_at, created_at)
    WHERE last_renewed_at IS NULL
  `);
  db.exec(`
    UPDATE inboxes
    SET status = CASE
      WHEN archived_at IS NOT NULL THEN 'archived'
      WHEN mode = 'persistent' AND paid = 0 AND status = 'sleeping' THEN 'sleeping'
      WHEN paid = 1 AND COALESCE(lease_expires_at, expires_at) >= unixepoch() THEN 'active'
      WHEN paid = 1 THEN 'expired'
      ELSE 'awaiting_payment'
    END
    WHERE status IS NULL OR status = ''
  `);
  db.exec(`
    UPDATE client_tokens
    SET status = 'expired'
    WHERE status = 'active'
      AND expires_at IS NOT NULL
      AND expires_at < unixepoch()
  `);

  return db;
}

module.exports = { createDb };
