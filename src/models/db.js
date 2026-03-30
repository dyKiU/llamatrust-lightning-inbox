const Database = require('better-sqlite3');
const path = require('path');

function createDb(dbPath = path.join(__dirname, '../../inboxes.db')) {
  const db = new Database(dbPath);

  // Base tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS inboxes (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      invoice TEXT,
      payment_hash TEXT,
      paid INTEGER DEFAULT 0,
      expires_at INTEGER NOT NULL,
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
  `);

  // Migrations — add new columns if they don't exist yet
  const existingCols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
  const migrations = [
    ['body',           'ALTER TABLE messages ADD COLUMN body TEXT'],           // legacy, keep for compat
    ['code',           'ALTER TABLE messages ADD COLUMN code TEXT'],
    ['extract_method', 'ALTER TABLE messages ADD COLUMN extract_method TEXT'],
    ['confidence',     'ALTER TABLE messages ADD COLUMN confidence REAL'],
    ['read_at',        'ALTER TABLE messages ADD COLUMN read_at INTEGER'],
    ['discarded',      'ALTER TABLE messages ADD COLUMN discarded INTEGER DEFAULT 0'],
    ['discard_reason', 'ALTER TABLE messages ADD COLUMN discard_reason TEXT'],
  ];
  for (const [col, sql] of migrations) {
    if (!existingCols.includes(col)) db.exec(sql);
  }

  return db;
}

module.exports = { createDb };
